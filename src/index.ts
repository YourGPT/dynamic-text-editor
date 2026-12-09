export { default as DraftPromptEditor } from "./components/DraftPromptEditor";
export type { DraftPromptEditorRef, DraftPromptEditorProps, EditorClassNames } from "./types/editor";

export { useDynamicTextEditor } from "./components/DynamicTextEditor/hooks/useDynamicTextEditor";
export type { useDynamicTextEditorProps } from "./components/DynamicTextEditor/hooks/useDynamicTextEditor";
export { DynamicTextEditor } from "./components/DynamicTextEditor";
export { default as DynamicTextEditorDefault } from "./components/DynamicTextEditor";
export type { DynamicTextEditorProps, DynamicTextEditorRef, BaseEditorItem } from "./components/DynamicTextEditor/types";

// Export CodeMirror Editor components
export { CMEditor } from "./components/CMEditor";
// Checks a text outside the editor, for example before saving it
export { findInvalidBlocks } from "./components/CMEditor/validator";
export type { CMEditorRef, AIEditHandler, AIEditRequest, AIEditMode, SendToChatHandler, SendToChatRequest, TemplateRules, TemplateIssue, ObjectGroup, SubexpressionHelper } from "./components/CMEditor";
export { CMEditorDemo } from "./components/CMEditorDemo";
