import 'reflect-metadata';

import { ShopLegalForm } from '../../shop-legal-form.enum';
import { CreateShopDto } from '../dto/create-shop.dto';
import { UpdateShopDto } from '../dto/update-shop.dto';
import { ShopCommandMapper } from './shop-command.mapper';

describe(ShopCommandMapper.name, () => {
  const mapper = new ShopCommandMapper();

  it('preserves a nested address UUID and rejects null or malformed identity', async () => {
    const dto = Object.assign(new UpdateShopDto(), {
      uuid: 'c7fd8d23-c843-4d47-8d23-33698a5f034f',
      version: 2,
      addresses: [{ uuid: '746abec4-9f55-400b-b64c-268ba5de1ab6', type: 'pickup', address: 'Адрес' }],
    });
    expect((await mapper.toUpdateCommand(dto)).addresses?.[0].uuid).toBe(dto.addresses[0].uuid);
    for (const uuid of [null, '', 'broken']) {
      await expect(
        mapper.toUpdateCommand({ ...dto, addresses: [{ ...dto.addresses[0], uuid }] } as UpdateShopDto),
      ).rejects.toBeDefined();
    }
  });

  it('creates and validates nested command objects', async () => {
    const command = await mapper.toCreateCommand(
      Object.assign(new CreateShopDto(), {
        name: 'Example shop',
        legalDetails: {
          legalForm: ShopLegalForm.LEGAL_ENTITY,
          legalName: 'ООО Пример',
          inn: '7700000001',
          kpp: '770001001',
          ogrn: '1027700000001',
          legalAddress: 'Москва',
          email: 'shop@example.ru',
        },
      }),
    );

    expect(command.legalDetails).toMatchObject({ inn: '7700000001', legalName: 'ООО Пример' });
  });

  it('rejects invalid nested legal details', async () => {
    await expect(
      mapper.toCreateCommand(
        Object.assign(new CreateShopDto(), {
          name: 'Example shop',
          legalDetails: {
            legalForm: ShopLegalForm.LEGAL_ENTITY,
            legalName: 'ООО Пример',
            inn: 'not-an-inn',
            ogrn: '1027700000001',
            legalAddress: 'Москва',
            email: 'shop@example.ru',
          },
        }),
      ),
    ).rejects.toBeDefined();
  });
});
