import "./newtab.css";
import "@fontsource-variable/inter";

import { createRoot } from "react-dom/client";

import { startPageText } from "../i18n.ts";
import { NewTabPage } from "./NewTabPage.tsx";

startPageText();
createRoot(document.getElementById("root")!).render(<NewTabPage />);
