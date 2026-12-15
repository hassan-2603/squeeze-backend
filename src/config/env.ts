import 'dotenv/config';

export const env = {
  PORT: Number(process.env.PORT ?? 4000),
  CORS_ORIGIN: process.env.CORS_ORIGIN ?? 'http://localhost:5173',
  DATABASE_URL: process.env.DATABASE_URL ?? '',
  CREDENTIAL_ENCRYPTION_KEY:
    process.env.CREDENTIAL_ENCRYPTION_KEY ??
    process.env.ENCRYPTION_KEY ??
    'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=',
  ZEBU_API_BASE_URL: process.env.ZEBU_API_BASE_URL ?? 'https://go.mynt.in/NorenWClientTP',
  ZEBU_WS_URL: process.env.ZEBU_WS_URL ?? 'wss://go.mynt.in/NorenWSTP/',
  ZEBU_PROXY_URL:
    process.env.ZEBU_HTTPS_PROXY ||
    process.env.ZEBU_HTTP_PROXY ||
    process.env.HTTPS_PROXY ||
    process.env.HTTP_PROXY ||
    '',
} as const;
