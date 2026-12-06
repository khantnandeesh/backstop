import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Relative base: the built page is served from a subfolder of the GitHub Pages site.
export default defineConfig({ base: "./", plugins: [react()], build: { target: "es2022" }, resolve: { dedupe: ["react", "react-dom"] } });
