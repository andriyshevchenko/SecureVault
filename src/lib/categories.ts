import { SecretCategory } from './types'

export interface CategoryInfo {
  value: SecretCategory
  label: string
  /** Value usually spans several lines (keys, certificates, code lists). */
  multiline?: boolean
  /** Hint shown under the value field. */
  hint?: string
}

// Keep in sync with VALID_CATEGORIES in server/vaultService.js (a test checks this).
export const CATEGORIES: CategoryInfo[] = [
  { value: 'password', label: 'Password' },
  { value: 'api-key', label: 'API Key' },
  { value: 'token', label: 'Token' },
  { value: 'oauth-client', label: 'OAuth Client Secret' },
  { value: 'connection-string', label: 'Connection String', hint: 'e.g. postgres://user:password@host:5432/db' },
  { value: 'webhook', label: 'Webhook URL', hint: 'The full URL including its secret part.' },
  { value: 'ssh-key', label: 'SSH Key', multiline: true, hint: 'Paste the whole private key, including the BEGIN/END lines.' },
  { value: 'encryption-key', label: 'Encryption Key', multiline: true },
  { value: 'certificate', label: 'Certificate', multiline: true, hint: 'PEM text, including the BEGIN/END lines.' },
  { value: 'license-key', label: 'License Key' },
  { value: 'recovery-codes', label: 'Recovery Codes', multiline: true, hint: 'One code per line.' },
  { value: 'crypto-wallet', label: 'Crypto Wallet', multiline: true, hint: 'Seed phrase or private key.' },
  { value: 'note', label: 'Secure Note', multiline: true },
  { value: 'other', label: 'Other', multiline: true },
]

export const VALID_CATEGORY_VALUES = CATEGORIES.map(c => c.value)

export const categoryInfo = (value: SecretCategory | string): CategoryInfo | undefined => CATEGORIES.find(c => c.value === value)
