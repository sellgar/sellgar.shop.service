import { IsEnum, IsOptional, IsString, IsUUID, MaxLength, MinLength, ValidateIf } from 'class-validator';

import { ShopAddressType } from '../../shop-address-type.enum';

export class ShopAddressCommand {
  @ValidateIf((_, value) => value !== undefined)
  @IsUUID()
  readonly uuid?: string;

  @IsEnum(ShopAddressType)
  readonly type: ShopAddressType;

  @IsString()
  @MinLength(1)
  @MaxLength(2048)
  readonly address: string;

  @IsOptional()
  @IsString()
  @MaxLength(2048)
  readonly comment?: string | null;
}
