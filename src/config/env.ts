import 'dotenv/config';

export const env = {
  PORT: Number(process.env.PORT ?? 4000),
  CORS_ORIGIN: process.env.CORS_ORIGIN ?? 'http://localhost:5173',
  DATABASE_URL: process.env.DATABASE_URL ?? '',
  ENCRYPTION_KEY:
    process.env.ENCRYPTION_KEY ??
    '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  ZEBU_API_BASE_URL: process.env.ZEBU_API_BASE_URL ?? 'https://go.mynt.in/NorenWClientAPI',
  ZEBU_WS_URL: process.env.ZEBU_WS_URL ?? 'wss://go.mynt.in/NorenWSAPI/',
  ZEBU_OAUTH_TOKEN_URL:
    process.env.ZEBU_OAUTH_TOKEN_URL ?? 'https://go.mynt.in/NorenWClientAPI/GenAcsTok',
  ZEBU_OAUTH_REDIRECT_URI:
    process.env.ZEBU_OAUTH_REDIRECT_URI ?? 'http://localhost:5173/zebu-callback',
} as const;
