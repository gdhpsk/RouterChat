// P14 public surface (§4.7): LibraryPage (lazy) and registerLibrary().
import { createElement, lazy, Suspense } from "react";
import { Skeleton } from "../ui/Skeleton";

const LazyLibraryPage = lazy(() => import("./LibraryPage"));

/** uiStore.page kind "library". The page itself is a lazy chunk (§0.1 rule 12); this wrapper only adds Suspense. */
export function LibraryPage(): JSX.Element {
  return createElement(Suspense, { fallback: createElement("div", { className: "lb-loading" }, createElement(Skeleton, { rows: 6 })) }, createElement(LazyLibraryPage));
}

export { registerLibrary, librarySearchEntries } from "./register";
export { startChatWithAssistant, startChatInProject, applyAssistantToConversation, insertPrompt } from "./actions";
