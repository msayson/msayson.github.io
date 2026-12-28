import sitemap from "@astrojs/sitemap";
import { defineConfig } from "astro/config";

export default defineConfig({
  site: "https://www.marksayson.com",
  trailingSlash: "always",
  integrations: [sitemap()],
});
