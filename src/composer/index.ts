// P11 public surface (§4.7): ComposerArea, ModelPickerHost, registerComposer.
export { ComposerArea } from "./ComposerArea";
export { ModelPickerHost } from "./models/ModelPickerHost";
export { registerComposer, composerCommands } from "./commands";
export { ModelChip, type ModelChipProps } from "./models/ModelChip";
export { requestComposer, type ComposerRequest } from "./bus";
