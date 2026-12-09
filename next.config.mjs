const isolatedVercelPreview = process.env.VERCEL_ENV === 'preview' && process.env.CHICKENFIT_LOCAL_PREVIEW !== '1'

/** @type {import('next').NextConfig} */
const nextConfig = {
  agentRules: false,
  devIndicators: false,
  ...(process.env.CHICKENFIT_LOCAL_PREVIEW === '1' ? {
    distDir: process.env.CHICKENFIT_PREVIEW_DEMO_SALES === '1' ? '.next-preview-demo-sales'
      : process.env.CHICKENFIT_PREVIEW_ISOLATED === '1' ? '.next-preview-isolated' : '.next-preview',
    async rewrites() {
      return ['rest/v1/rpc', 'storage/v1'].map((path) => ({
        source: `/${path}/:resource*`,
        destination: `http://127.0.0.1:${process.env.CHICKENFIT_PREVIEW_RPC_PORT ?? '3101'}/${path}/:resource*`,
      }))
    },
  } : {}),
  images: { unoptimized: true },
  // id сборки в клиенте: баннер «Обновление готово» сравнивает его с /api/pos-notice
  env: {
    NEXT_PUBLIC_BUILD_ID: process.env.VERCEL_GIT_COMMIT_SHA ?? 'dev',
    // Git previews render without a database. Live reviews use the separate fixture server.
    ...(isolatedVercelPreview ? {
      NEXT_PUBLIC_SUPABASE_URL: '',
      NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: '',
      NEXT_PUBLIC_SUPABASE_ANON_KEY: '',
    } : {}),
  },
}

export default nextConfig
