/**
 * P02 design system barrel: primitives, icons, hooks, helpers and registries.
 * Styles: import "src/styles/tokens.css", "src/styles/base.css" and "src/ui/ui.css" once at the entry (P99).
 * Non-UI code (engine, providers) imports "src/ui/registry/commands" directly, never this barrel.
 */

// icons
export { Icon, ICON_NAMES, type IconName } from "./icons";

// primitives
export { Button, type ButtonProps, type Size } from "./Button";
export { IconButton, type IconButtonProps } from "./IconButton";
export { Chip, type ChipProps } from "./Chip";
export { Menu, ContextMenu, type MenuItem, type MenuProps } from "./Menu";
export { Popover, useFloating, rectOf, type PopoverProps, type Placement } from "./Popover";
export { Dialog, ConfirmDialog, type DialogProps } from "./Dialog";
export { Sheet, type SheetProps } from "./Sheet";
export { Tabs, type TabItem, type TabsProps } from "./Tabs";
export { Segmented, type SegmentedProps } from "./Segmented";
export { Switch, Checkbox, type SwitchProps } from "./Switch";
export { Select, type SelectOption, type SelectProps } from "./Select";
export { Combo, filterComboOptions, type ComboOption, type ComboProps } from "./Combo";
export { TextField, type TextFieldProps } from "./TextField";
export { TextArea, type TextAreaProps } from "./TextArea";
export { NumberField, parseNumberInput } from "./NumberField";
export { Slider } from "./Slider";
export { KeyRecorder } from "./KeyRecorder";
export { Tooltip, type TooltipProps } from "./Tooltip";
export { Kbd } from "./Kbd";
export { StatusDot, type Status } from "./StatusDot";
export { ErrorBoundary } from "./ErrorBoundary";
export { SimpleMarkdown } from "./SimpleMarkdown";
export { DiffView, type DiffViewProps } from "./DiffView";
export { toSplitRows, diffCounts, type SplitRow } from "./diffRows";
export { Skeleton } from "./Skeleton";
export { Spinner } from "./Spinner";
export { ProgressRing } from "./ProgressRing";
export { Badge, type Tone } from "./Badge";
export { ModelBadge, hueFromId, monogram } from "./ModelBadge";
export { Disclosure } from "./Disclosure";
export { EmptyState } from "./EmptyState";
export { InlineError } from "./InlineError";
export { SettingRow, SettingGroup } from "./SettingRow";
export { Resizer } from "./Resizer";
export { VirtualList, type VirtualListProps, type VirtualListHandle } from "./VirtualList";

// hooks and helpers
export { useDismiss, useRovingFocus, useResizeObserver, useMediaQuery, useEvent, useControllable, mergeRefs, useStableId, observeResize, type DismissOptions } from "./hooks";
export { fuzzyScore, fuzzyMatch, fuzzyFilter, type FuzzyMatch } from "./fuzzy";
export { highlightMatch } from "./highlight";
export { applyAppearance, resolveAppearance, type AppearanceSettings } from "./appearance";
export { openExternal, safeLinkUrl } from "./openExternal";
export { computePosition, type Rect } from "./position";
export { partitionTabs, type TabsPartition } from "./tabsOverflow";
export { buildOffsets, findIndex, computeRange, fixedRange, isNearBottom, scrollTargetFor, estimateTextHeight, type Range } from "./virtualMath";

// registries
export * from "./registry";
