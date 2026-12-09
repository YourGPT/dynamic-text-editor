# Dynamic Prompt Editor

A flexible and customizable prompt editor for React applications with variable suggestions and autocompletion.

🔗 [Live Demo](https://dynamic-prompt-editor.vercel.app)

## Features

- 🚀 Variable suggestions with customizable triggers
- ⌨️ Keyboard navigation
- 🎨 Custom styling support with styled-components
- 🔧 Custom rendering capabilities
- 📝 Rich text editing powered by Quill
- 📱 Responsive design

## Installation

```bash
npm install dynamic-prompt-editor
```

## Basic Usage

```tsx
import { DynamicTextEditor } from "dynamic-prompt-editor";

function App() {
  const [value, setValue] = useState("Hello {{VISITOR.name}}!");

  const suggestions = [
    {
      id: "visitor.name",
      label: "VISITOR.name",
      value: "VISITOR.name",
      category: "Visitor",
      description: "The visitor's full name",
    },
  ];

  return <DynamicTextEditor value={value} onChange={setValue} suggestions={suggestions} />;
}
```

## Props

| Prop                | Type                            | Required | Description                    |
| ------------------- | ------------------------------- | -------- | ------------------------------ |
| value               | string                          | Yes      | The editor content             |
| onChange            | (value: string) => void         | Yes      | Change handler                 |
| suggestions         | BaseEditorItem[]                | Yes      | Array of suggestion items      |
| placeholder         | string                          | No       | Editor placeholder             |
| className           | string                          | No       | Additional CSS class           |
| classNames          | EditorClassNames                | No       | Custom class names object      |
| renderItem          | (item, isSelected) => ReactNode | No       | Custom item renderer           |
| renderCategory      | (item) => ReactNode             | No       | Custom category renderer       |
| renderDescription   | (item) => ReactNode             | No       | Custom description renderer    |
| minSuggestionWidth  | number                          | No       | Min width of suggestion box    |
| maxSuggestionWidth  | number                          | No       | Max width of suggestion box    |
| maxSuggestionHeight | number                          | No       | Max height of suggestion box   |
| suggestionTrigger   | string                          | No       | Custom trigger (default: '{{') |
| suggestionClosing   | string                          | No       | Custom closing (default: '}}') |
| showCustomToolbar   | boolean                         | No       | Show formatting toolbar        |

## Examples

### Custom Styling

```tsx
<DynamicTextEditor
  value={value}
  onChange={setValue}
  suggestions={suggestions}
  classNames={{
    root: "custom-editor",
    editor: "custom-editor__input",
    suggestions: "custom-editor__suggestions",
    suggestion: "custom-editor__suggestion",
    suggestionSelected: "custom-editor__suggestion--selected",
    category: "custom-editor__category",
    description: "custom-editor__description",
  }}
/>
```

### Custom Rendering

```tsx
const renderCustomItem = (item, isSelected, isHovered) => (
  <div
    style={{
      padding: "8px",
      backgroundColor: isSelected ? "#f0f9ff" : isHovered ? "#f8fafc" : "transparent",
    }}
  >
    <div style={{ fontWeight: "bold" }}>{item.label}</div>
    <div style={{ fontSize: "0.9em", color: "#666" }}>{item.description}</div>
  </div>
);

<DynamicTextEditor value={value} onChange={setValue} suggestions={suggestions} renderItem={renderCustomItem} />;
```

### Custom Triggers

```tsx
<DynamicTextEditor value={value} onChange={setValue} suggestions={suggestions} suggestionTrigger="${" suggestionClosing="}" />
```

## CMEditor

`CMEditor` is a prompt editor built on CodeMirror for Handlebars-style templates. It suggests variables after `{{`, underlines broken `{{ }}` tags, and can let users edit selected text with AI.

```tsx
import { CMEditor } from "dynamic-prompt-editor";

<CMEditor value={value} onChange={setValue} suggestions={[{ value: "user.name", description: "The user's name" }]} />;
```

| Prop              | Type                                   | Description                                                                                       |
| ----------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------- |
| value             | string                                 | The text                                                                                          |
| onChange          | (value: string) => void                | Change handler                                                                                    |
| suggestions       | EditorSuggestion[]                     | Variables offered after `{{`: `{ value, label?, description?, category? }`                       |
| placeholder       | string                                 | Placeholder text                                                                                  |
| className         | string                                 | Class for the box around the editor                                                               |
| multiLine         | boolean                                | `false` makes a single-line input (default `true`)                                                |
| maxCharCount      | number                                 | Most characters allowed                                                                           |
| validate          | boolean                                | Underline broken `{{ }}` tags (default `true`)                                                    |
| templateRules     | TemplateRules                          | The helpers your template engine registers (see below)                                            |
| onAIEdit          | (request, signal) => Promise\<string\> | Turns on Ask AI for selected text: return the rewrite                                             |
| onSendToChat      | (request) => void                      | Adds a button that hands the selected text to your app's chat (needs `onAIEdit`)                  |
| sendToChatLabel   | string                                 | Name of that chat on the button (default `"Chat"`)                                                |

A multi-line editor can be given a max height through `className` (for example `max-h-64`): the box keeps that height and the text scrolls inside the editor. The box itself never scrolls or hides what sticks out (an `overflow` class on it has no effect), so the popups (the `{{` menu, Ask AI) aren't cut off. They also stay inside the scroll areas and side panels around the editor.

### Template rules

By default the editor knows only the Handlebars built-ins. `templateRules` tells it about your own helpers. Every field is optional.

| Field                | Type                       | What it does                                                                                                           |
| -------------------- | -------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| helpers              | string[]                   | Your helpers. When given, any other helper name is underlined as unknown                                               |
| namedOptionHelpers   | Record<string, string[]>   | Helpers that read only `name='value'` options, with the options each reads                                             |
| dateHelpers          | string[]                   | Helpers whose `timezone='…'` and `format='…'` values get pickers and checks                                            |
| defaultDateFormat    | string                     | The format a date helper uses when none is given (moment.js tokens)                                                   |
| objectHelpers        | string[]                   | Helpers that take a whole variable group, like `{{json user}}`                                                         |
| objectGroups         | { name, description }[]    | The groups offered for those helpers                                                                                   |
| openGroups           | string[]                   | Groups whose fields can't all be listed, so any field is allowed                                                       |
| subexpressionHelpers | { name, snippet, description }[] | Helpers offered inside an empty `( )`, like `{{#if (eq …)}}`                                                     |
| blockHelpers         | string[]                   | Your helpers that can wrap text as `{{#name}}…{{/name}}`. When given, a block (or inverse section `{{^name}}`) opened with any other known helper is underlined. Known: listed in `helpers`, `conditionHelpers` or the suggestions. Other names aren't checked, since `{{#items}}…{{/items}}` can be a variable |
| conditionHelpers     | string[]                   | Helpers that give back true or false. Used as a block, the message suggests `{{#if (name …)}}` instead                 |

```tsx
const rules = {
  helpers: ["and", "or", "eq", "lowercase"],
  blockHelpers: ["eq"],
  conditionHelpers: ["and", "or", "eq"],
};

<CMEditor value={value} onChange={setValue} suggestions={suggestions} templateRules={rules} />;
```

With these rules, `{{#and user.email user.phone}}Hi{{/and}}` is underlined. `and` only gives back true or false, so the block would print that instead of "Hi". The message suggests `{{#if (and user.email user.phone)}}Hi{{/if}}`.

### Checking text before saving

`findInvalidBlocks` runs the same block check outside the editor, for example on Save. It returns the blocks that can't wrap text, each with its position and message. If your `suggestions` name helpers that `rules.helpers` doesn't list, pass them too, so it finds the same blocks as the editor:

```ts
import { findInvalidBlocks } from "dynamic-prompt-editor";

const [issue] = findInvalidBlocks(text, rules, suggestions);
if (issue) showError(issue.message); // issue: { from, to, severity, message }
```

## Contributing

Contributions are welcome! Please feel free to submit a Pull Request.

## License

MIT
