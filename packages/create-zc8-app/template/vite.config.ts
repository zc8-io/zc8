import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Port 5173: add http://localhost:5173 to your publishable key's origins (zc8 › Administration › Developers).
export default defineConfig({ plugins: [react()], server: { port: 5173, strictPort: true } });
