import React from "react";
import { createRoot } from "react-dom/client";
import "../ui/theme";
import "./player.css";
import { App } from "./App";

const container = document.getElementById("keqing-music-root");
if (!container) {
  throw new Error("Root element #keqing-music-root not found");
}

const root = createRoot(container);
root.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
