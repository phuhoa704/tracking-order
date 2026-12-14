import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'crypto';

const EXAMPLE_ENCRYPTION_KEY = 'dev-oms-aes256-encryption-secret-key-32bytes';

@Injectable()
export class CryptoService {
  private readonly key: Buffer;

  constructor(config: ConfigService) {
    const rawKey = config.get<string>('ENCRYPTION_KEY', EXAMPLE_ENCRYPTION_KEY);
    const configuredKey = (rawKey ?? '').trim();
    const shopeeConfigured =
      (config.get<string>('SHOPEE_PARTNER_ID', '') ?? '').trim() !== '' ||
      (config.get<string>('SHOPEE_PARTNER_KEY', '') ?? '').trim() !== '';
    const tiktokConfigured =
      (config.get<string>('TIKTOK_APP_KEY', '') ?? '').trim() !== '' ||
      (config.get<string>('TIKTOK_APP_SECRET', '') ?? '').trim() !== '';
    if ((shopeeConfigured || tiktokConfigured) && (configuredKey === '' || configuredKey === EXAMPLE_ENCRYPTION_KEY)) {
      throw new Error(
        shopeeConfigured
          ? 'ENCRYPTION_KEY must be set to a secret value when Shopee credentials are configured'
          : 'ENCRYPTION_KEY must be set to a secret value when TikTok Shop credentials are configured',
      );
    }
    this.key = crypto.createHash('sha256').update(rawKey).digest();
  }

  encrypt(plaintext: string): string {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.key, iv);
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return `${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
  }

  decrypt(ciphertext: string): string {
    const [ivHex, tagHex, dataHex] = ciphertext.split(':');
    if (!ivHex || !tagHex || !dataHex) {
      throw new Error('Invalid encrypted token format');
    }
    const decipher = crypto.createDecipheriv('aes-256-gcm', this.key, Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    const decrypted = Buffer.concat([decipher.update(Buffer.from(dataHex, 'hex')), decipher.final()]);
    return decrypted.toString('utf8');
  }
}
