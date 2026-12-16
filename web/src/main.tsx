import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { DialogHost } from "./dialogs.tsx";
import { LiveProvider } from "./live.tsx";
import { ClaudeToast, ReviewProvider } from "./Review.tsx";
import "./styles.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <LiveProvider>
      <ReviewProvider>
        <App />
        <ClaudeToast />
        <DialogHost />
      </ReviewProvider>
    </LiveProvider>
  </StrictMode>,
);
