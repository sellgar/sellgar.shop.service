import 'reflect-metadata';

import { BadRequestException, ConflictException } from '@nestjs/common';
import { OutboxWriter } from '@sellgar/outbox';
import { CursorPagination } from '@sellgar/pagination';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { DataSource } from 'typeorm';

import { databaseOptions } from '../src/database/database.options';
import { ShopOutboxService } from '../src/integration/outbox/shop-outbox.service';
import { ShopRepository } from '../src/shop/repository/shop.repository';
import { ShopAddressType } from '../src/shop/shop-address-type.enum';

// Migrations and writes are confined to a new schema, never the source environment's tables.
describe('Stable Shop address identity in isolated PostgreSQL', () => {
  const schema = `shop_address_test_${randomUUID().replace(/-/g, '')}`;
  const first = { type: ShopAddressType.PICKUP, address: 'Первый адрес' };
  const second = { type: ShopAddressType.PICKUP, address: 'Второй адрес' };
  let admin: DataSource;
  let db: DataSource;
  let repository: ShopRepository;

  beforeAll(async () => {
    const envFile = process.env.SHOP_TEST_ENV_FILE;
    const env = { ...(envFile ? parseEnv(readFileSync(envFile, 'utf8')) : {}), ...process.env };
    const options = databaseOptions(env);
    if (options.type !== 'postgres') throw new Error('This integration test requires PostgreSQL');
    admin = await new DataSource({ ...options, installExtensions: false }).initialize();
    await admin.query(`CREATE SCHEMA "${schema}"`);
    db = await new DataSource({
      ...options,
      schema,
      installExtensions: false,
      extra: { options: `-c search_path=${schema},public` },
    }).initialize();
    await db.runMigrations();
    repository = new ShopRepository(
      db,
      new ShopOutboxService(new OutboxWriter({ producer: 'shop_srv', eventClientToken: 'unused' })),
      new CursorPagination('shop-integration-pagination-key-32-bytes'),
    );
  });

  beforeEach(async () => {
    await db.query('TRUNCATE shop, outbox_event CASCADE');
  });

  afterAll(async () => {
    if (db?.isInitialized) await db.destroy();
    if (admin?.isInitialized) {
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.destroy();
    }
  });

  it('retains IDs through text/type edits and reordering, adds new IDs and removes omitted addresses', async () => {
    const created = await repository.create({ name: 'Магазин', addresses: [first, second] });
    const [a, b] = created.addresses;
    const updated = await repository.update({
      uuid: created.uuid,
      version: created.version,
      addresses: [
        { uuid: b.uuid, ...second, address: 'Изменённый адрес' },
        { uuid: a.uuid, ...first, type: ShopAddressType.RETURNS },
        first,
      ],
    });
    expect(updated.addresses.map(({ uuid }) => uuid).slice(0, 2)).toEqual([b.uuid, a.uuid]);
    expect(updated.addresses[2].uuid).not.toBe(a.uuid);
    expect(updated.addresses[2].uuid).not.toBe(b.uuid);
    expect(updated.addresses.map(({ sortOrder }) => sortOrder)).toEqual([0, 1, 2]);
    expect(updated.addresses[0].address).toBe('Изменённый адрес');
    expect(updated.addresses[1].type).toBe(ShopAddressType.RETURNS);

    const reduced = await repository.update({
      uuid: created.uuid,
      version: updated.version,
      addresses: [{ uuid: b.uuid, ...second }],
    });
    expect(reduced.addresses.map(({ uuid }) => uuid)).toEqual([b.uuid]);
    const [event] = await db.query('SELECT payload FROM outbox_event WHERE aggregate_version = $1', [reduced.version]);
    expect(event.payload.addresses.map(({ uuid }: { uuid: string }) => uuid)).toEqual([b.uuid]);
    expect((await db.query('SELECT uuid FROM shop_address')).map(({ uuid }: { uuid: string }) => uuid)).toEqual([
      b.uuid,
    ]);
  });

  it('keeps omitted collection and clears an explicitly empty array', async () => {
    const created = await repository.create({ name: 'Магазин', addresses: [first] });
    const renamed = await repository.update({ uuid: created.uuid, version: created.version, name: 'Новое имя' });
    expect(renamed.addresses).toEqual(created.addresses);
    const cleared = await repository.update({ uuid: created.uuid, version: renamed.version, addresses: [] });
    expect(cleared.addresses).toEqual([]);
  });

  it.each(['foreign', 'unknown', 'duplicate', 'duplicate case'])(
    'rejects %s UUIDs without changing the shop, addresses or outbox',
    async (scenario) => {
      const created = await repository.create({ name: 'Первый', addresses: [first] });
      const other = await repository.create({ name: 'Второй', addresses: [second] });
      const uuid = created.addresses[0].uuid;
      const addresses =
        scenario === 'foreign'
          ? [{ ...first, uuid: other.addresses[0].uuid }]
          : scenario === 'unknown'
            ? [{ ...first, uuid: randomUUID() }]
            : [
                { ...first, uuid },
                { ...second, uuid: scenario === 'duplicate case' ? uuid.toUpperCase() : uuid },
              ];
      await expect(
        repository.update({ uuid: created.uuid, version: created.version, name: 'Не сохранять', addresses }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(await repository.getByUuid(created.uuid)).toEqual(created);
      expect(await repository.getByUuid(other.uuid)).toEqual(other);
      expect(await db.query('SELECT uuid FROM outbox_event')).toHaveLength(2);
    },
  );

  it('does not accept an address UUID when creating a new shop', async () => {
    await expect(
      repository.create({ name: 'Магазин', addresses: [{ ...first, uuid: randomUUID() }] }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(await db.query('SELECT uuid FROM shop')).toHaveLength(0);
    expect(await db.query('SELECT uuid FROM outbox_event')).toHaveLength(0);
  });

  it('serializes concurrent edits under the shop version, with only one effect and event', async () => {
    const created = await repository.create({ name: 'Магазин', addresses: [first] });
    const command = {
      uuid: created.uuid,
      version: created.version,
      addresses: [{ ...first, uuid: created.addresses[0].uuid }],
    };
    const results = await Promise.allSettled([
      repository.update(command),
      repository.update({ ...command, addresses: [{ ...command.addresses[0], address: 'Другой адрес' }] }),
    ]);
    expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find(({ status }) => status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason).toBeInstanceOf(ConflictException);
    expect(await db.query('SELECT uuid FROM shop_address')).toHaveLength(1);
    expect(await db.query('SELECT uuid FROM outbox_event')).toHaveLength(2);
  });

  it('rolls address changes back if the outbox cannot be written', async () => {
    const created = await repository.create({ name: 'Магазин', addresses: [first] });
    const failing = new ShopRepository(
      db,
      {
        updated: async () => {
          throw new Error('outbox unavailable');
        },
      } as unknown as ShopOutboxService,
      new CursorPagination('shop-integration-pagination-key-32-bytes'),
    );
    await expect(failing.update({ uuid: created.uuid, version: created.version, addresses: [] })).rejects.toThrow(
      'outbox unavailable',
    );
    expect(await repository.getByUuid(created.uuid)).toEqual(created);
    expect(await db.query('SELECT uuid FROM outbox_event')).toHaveLength(1);
  });
});
