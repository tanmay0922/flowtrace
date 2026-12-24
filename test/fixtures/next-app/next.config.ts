const nextConfig = {
  async rewrites() { return [{ source: "/api/search/:path*", destination: "https://search.example.com/:path*" }]; },
  async redirects() { return [{ source: "/old", destination: "/new", permanent: true }]; },
};
export default nextConfig;
