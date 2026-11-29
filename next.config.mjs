/** @type {import('next').NextConfig} */
const nextConfig = {
  agentRules: false,
  devIndicators: false,
  ...(process.env.CHICKENFIT_LOCAL_PREVIEW === '1' ? {
    distDir: '.next-preview',
    async rewrites() {
      return [{
        source: '/storage/v1/object/public/:path*',
        destination: 'http://127.0.0.1:3101/storage/v1/object/public/:path*',
      }]
    },
  } : {}),
  images: { unoptimized: true },
  // id сборки в клиенте: баннер «Обновление готово» сравнивает его с /api/pos-notice
  env: { NEXT_PUBLIC_BUILD_ID: process.env.VERCEL_GIT_COMMIT_SHA ?? 'dev' },
}

export default nextConfig
