import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource/dotgothic16";

const root = document.getElementById("root");
if (root)
  createRoot(root).render(
    <StrictMode>
      <p>無人学会</p>
    </StrictMode>,
  );
