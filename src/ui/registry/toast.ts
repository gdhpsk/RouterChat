/** Toasts (§4.6.6). The queue lives in toastStore.ts (DOM-free); ToastHost renders it. */
export { toast, pauseToasts, MAX_TOASTS, type ToastOptions, type ToastEntry } from "./toastStore";
export { ToastHost } from "./ToastHost";
