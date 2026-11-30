import "../page.css";
import "@fontsource-variable/inter";

import { createRoot } from "react-dom/client";

import { startPageText } from "../i18n.ts";
import { AddComputer, isAddPage } from "./AddComputer.tsx";
import { PairPage } from "./PairPage.tsx";

startPageText();
// `pair.html#add` pairs another computer beside this one (Settings → Connections → Other computers).
createRoot(document.getElementById("root")!).render(isAddPage() ? <AddComputer /> : <PairPage />);
