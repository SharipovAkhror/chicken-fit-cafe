/** @type {import('next').NextConfig} */
const nextConfig = {
  agentRules: false,
  devIndicators: false,
  ...(process.env.CHICKENFIT_LOCAL_PREVIEW === '1' ? {
    distDir: process.env.CHICKENFIT_PREVIEW_ISOLATED === '1' ? '.next-preview-isolated' : '.next-preview',
    async rewrites() {
      return ['rest/v1/rpc', 'storage/v1'].map((path) => ({
        source: `/${path}/:resource*`,
        destination: `http://127.0.0.1:${process.env.CHICKENFIT_PREVIEW_RPC_PORT ?? '3101'}/${path}/:resource*`,
      }))
    },
  } : {}),
  images: { unoptimized: true },
  // id сборки в клиенте: баннер «Обновление готово» сравнивает его с /api/pos-notice
  env: { NEXT_PUBLIC_BUILD_ID: process.env.VERCEL_GIT_COMMIT_SHA ?? 'dev' },
}

export default nextConfig
