import "../page.css";

import { createRoot } from "react-dom/client";

import { startPageText } from "../i18n.ts";
import { UpdatedPage } from "./UpdatedPage.tsx";

startPageText();
createRoot(document.getElementById("root")!).render(<UpdatedPage />);
