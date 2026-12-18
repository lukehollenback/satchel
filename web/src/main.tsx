import "./styles/tokens.css";
import "./styles/base.css";
import "./styles/header.css";

import { QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { App } from "./app.tsx";
import { createQueryClient } from "./queries.ts";

const root = document.getElementById("root");
if (root === null) throw new Error("The page has no element for the app.");
createRoot(root).render(
  <StrictMode>
    <QueryClientProvider client={createQueryClient()}>
      <App />
    </QueryClientProvider>
  </StrictMode>,
);
