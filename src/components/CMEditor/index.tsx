import { useEffect, useRef, useState, useMemo, memo, forwardRef, useImperativeHandle } from "react";
import { styled } from "styled-components";
import { EditorState, StateField, Transaction, Compartment } from "@codemirror/state";
import { EditorView, Decoration, DecorationSet, keymap, WidgetType } from "@codemirror/view";
import { autocompletion, startCompletion, completionKeymap } from "@codemirror/autocomplete";
import { categoryField, createCompletionSource, EditorSuggestion, menuHeaderPlugin, openPickerOnClick, renderMenuOption, shouldOpenMenu } from "./completion";
import { buildTemplateConfig, templateConfigFacet, templateIssuesField } from "./validator";
import { syntaxHighlighting, HighlightStyle } from "@codemirror/language";
import { tags } from "@lezer/highlight";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";

// Define compartments for reconfigurable extensions
const autocompleteCompartment = new Compartment();
const eventHandlersCompartment = new Compartment();
const changeListenerCompartment = new Compartment();
const templateConfigCompartment = new Compartment();

// The {{ dropdown: search header, categories, and the timezone / date-format pickers
function menuAutocompletion(suggestions: EditorSuggestion[]) {
  return autocompletion({
    override: [createCompletionSource(suggestions)],
    activateOnTyping: true,
    closeOnBlur: false,
    maxRenderedOptions: 500,
    addToOptions: [{ render: renderMenuOption, position: 20 }],
    icons: false,
  });
}

interface CMEditorProps {
  value: string;
  onChange: (value: string) => void;
  suggestions: EditorSuggestion[];
  placeholder?: string;
  validate?: boolean; // Underline broken {{ }} tags (default true)
  className?: string;
  onBlur?: (event: { target: { value: string } }) => void;
  onKeyDown?: (event: KeyboardEvent) => void;
  multiLine?: boolean; // Whether editor allows multiple lines (true) or acts like a single-line input (false)
  wordBreak?: boolean; // Whether to allow word breaking
  maxCharCount?: number; // Maximum number of characters allowed
  onCharLimitExceed?: (attemptedValue: string, truncatedValue: string) => void; // New callback prop
}

export interface CMEditorRef {
  view: EditorView | null;
  replaceSelection: (text: string) => string; // Return the text that was selected
  transformSelection: (callback: (selectedText: string) => string) => string; // Transform the selected text with a callback
  insertTextAtCursor: (text: string) => void;
  focus: () => void;
}

// Create a highlight style for variables
const highlightStyle = HighlightStyle.define([
  {
    tag: tags.className,
    class: "cm-variable-highlight",
  },
]);

// RegExp for finding variables in {{...}} format
const variableRegex = /\{\{([^}]*)\}\}/g;

// Function to find all variables in text
function findVariables(text: string) {
  const variables = [];
  let match;
  while ((match = variableRegex.exec(text)) !== null) {
    variables.push({
      from: match.index,
      to: match.index + (match[0]?.length || 0),
      text: match[1],
    });
  }
  return variables;
}

// Create a decoration for variables
const variableDecoration = Decoration.mark({
  class: "cm-variable-highlight",
  tagName: "span",
});

// Create a state field for variable decorations
const variableField = StateField.define<DecorationSet>({
  create(state) {
    // Apply decorations on initial state
    const text = state.doc.toString();
    const vars = findVariables(text);
    return Decoration.set(vars.map((v) => variableDecoration.range(v.from, v.to)));
  },
  update(decorations: DecorationSet, tr: Transaction) {
    decorations = decorations.map(tr.changes);
    if (!tr.docChanged) return decorations;

    const doc = tr.state.doc;
    const text = doc.toString();
    const vars = findVariables(text);

    return Decoration.set(vars.map((v) => variableDecoration.range(v.from, v.to)));
  },
  provide(field) {
    return EditorView.decorations.from(field);
  },
});

// Check the current document position for {{ pattern and show suggestions if found
function checkForVariableStart(view: EditorView) {
  if (shouldOpenMenu(view.state, view.state.selection.main.head)) {
    startCompletion(view);
    return true;
  }
  return false;
}

// Create a placeholder extension
function placeholderExtension(placeholder: string) {
  return EditorView.decorations.of((view) => {
    // Only show placeholder when editor is empty
    if (view.state?.doc?.length > 0) return Decoration.none;

    // Create a placeholder decoration at position 0
    return Decoration.set([
      Decoration.widget({
        widget: new (class extends WidgetType {
          toDOM() {
            const span = document.createElement("span");
            span.className = "cm-placeholder";
            span.textContent = placeholder;
            return span;
          }
          ignoreEvent() {
            return true;
          }
        })(),
        side: 1,
      }).range(0),
    ]);
  });
}

// Convert to memoized component with explicit props comparison and forward ref
export const CMEditor = memo(
  forwardRef<CMEditorRef, CMEditorProps>(({ value, onChange, suggestions, placeholder, className, onBlur, onKeyDown, multiLine = true, wordBreak = false, maxCharCount, onCharLimitExceed, validate = true }, ref) => {
    const editorRef = useRef<HTMLDivElement>(null);
    const viewRef = useRef<EditorView | null>(null);
    const initializedRef = useRef(false);
    const [isInitialized, setIsInitialized] = useState(false);

    // Expose methods via ref
    useImperativeHandle(
      ref,
      () => ({
        view: viewRef.current,
        replaceSelection: (text: string) => {
          if (!viewRef.current) return "";
          const selection = viewRef.current.state.selection;
          const selectedText = viewRef.current.state.sliceDoc(selection.main.from, selection.main.to);
          viewRef.current.dispatch({
            changes: { from: selection.main.from, to: selection.main.to, insert: text },
            selection: { anchor: selection.main.from + text.length },
          });
          return selectedText;
        },
        transformSelection: (callback: (selectedText: string) => string) => {
          if (!viewRef.current) return "";
          const selection = viewRef.current.state.selection;
          const selectedText = viewRef.current.state.sliceDoc(selection.main.from, selection.main.to);
          const replacement = callback(selectedText);
          viewRef.current.dispatch({
            changes: { from: selection.main.from, to: selection.main.to, insert: replacement },
            selection: { anchor: selection.main.from + replacement.length },
          });
          return selectedText;
        },
        insertTextAtCursor: (text: string) => {
          if (!viewRef.current) return;
          const selection = viewRef.current.state.selection;
          viewRef.current.dispatch({
            changes: { from: selection.main.from, insert: text },
            selection: { anchor: selection.main.from + text.length },
          });
        },
        focus: () => {
          viewRef.current?.focus();
        },
      }),
      [viewRef.current]
    );

    // Memoize enhancedSuggestions to prevent recreating on every render
    const enhancedSuggestions = useMemo(() => suggestions.map((s) => ({ ...s, source: s })), [suggestions]);

    // Handle clicks on the container to focus the editor
    const handleContainerClick = (e: React.MouseEvent) => {
      if (viewRef.current && e.target === e.currentTarget) {
        // Only handle clicks directly on the container (not on editor content)
        viewRef.current.focus();
      }
    };

    // Initialize editor only once
    useEffect(() => {
      if (!editorRef.current || initializedRef.current) return;
      initializedRef.current = true;

      const baseExtensions = [
        // Basic editor setup
        // Only apply line wrapping if not in single-line mode
        multiLine !== false ? EditorView.lineWrapping : [],
        syntaxHighlighting(highlightStyle),

        // Add custom styling for single-line mode
        EditorView.theme({
          "&.cm-editor": {
            fontSize: "inherit",
            fontFamily: "inherit",
          },
          "&.cm-editor.cm-single-line .cm-scroller": {
            overflow: "hidden auto",
          },
          "&.cm-editor.cm-single-line .cm-content": {
            minHeight: "40px",
            height: "40px",
          },
          "&.cm-editor.cm-single-line .cm-line": {
            padding: "0",
            lineHeight: "38px",
            display: "inline-block",
          },
        }),

        // Placeholder (if provided)
        placeholder ? placeholderExtension(placeholder) : [],

        // History extension for undo/redo functionality
        history(),

        // Add a high-priority keymap handler for Enter to ensure we catch it first
        keymap.of([
          {
            key: "Enter",
            run: (view) => {
              // Check if adding a newline would exceed the limit
              if (maxCharCount !== undefined) {
                const currentLength = view.state.doc.length;
                if (currentLength >= maxCharCount) {
                  if (onCharLimitExceed) {
                    const currentValue = view.state.doc.toString();
                    onCharLimitExceed(currentValue + "\n", currentValue);
                  }
                  return true; // Prevent the enter key
                }
              }

              if (onKeyDown) {
                const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true });
                onKeyDown(event);
                if (event.defaultPrevented) {
                  return true;
                }
              }

              // If multiLine is false, always prevent new lines
              if (multiLine === false) {
                return true;
              }

              return false;
            },
            preventDefault: true,
          },
        ]),

        // Ensure space key is not accidentally intercepted
        keymap.of([
          {
            key: " ",
            run: () => {
              // Always return false to ensure space is handled normally
              return false;
            },
            preventDefault: false,
          },
        ]),

        // Include keymaps for basic editing, history, and indentation
        keymap.of([...defaultKeymap, ...historyKeymap, indentWithTab]),

        // Include keymap for completions
        keymap.of(completionKeymap),

        // Variable highlighting
        variableField,

        // Handle events in a compartment so they can be updated when props change
        eventHandlersCompartment.of(
          EditorView.domEventHandlers({
            paste: (event) => {
              console.log("[CMEditor] Paste event triggered in eventHandlersCompartment");
              if (maxCharCount !== undefined && viewRef.current) {
                console.log("[CMEditor] Handling paste with maxCharCount:", maxCharCount);
                event.preventDefault(); // Always prevent default paste

                const clipboardData = event.clipboardData;
                if (clipboardData) {
                  const pastedText = clipboardData.getData("text");
                  console.log("[CMEditor] Pasted text:", pastedText);
                  const currentValue = viewRef.current.state.doc.toString();
                  const selection = viewRef.current.state.selection.main;
                  console.log("[CMEditor] Current selection:", { from: selection.from, to: selection.to });

                  // Ensure valid selection points
                  const safeFrom = Math.max(0, Math.min(selection.from, currentValue.length));
                  const safeTo = Math.max(0, Math.min(selection.to, currentValue.length));

                  // Calculate what the new value would be after paste
                  const beforeSelection = currentValue.slice(0, safeFrom);
                  const afterSelection = currentValue.slice(safeTo);
                  const wouldBeValue = beforeSelection + pastedText + afterSelection;
                  console.log("[CMEditor] Would be value length:", wouldBeValue.length);

                  if (wouldBeValue.length > maxCharCount) {
                    console.log("[CMEditor] Paste would exceed maxCharCount");
                    // Calculate how much of the pasted text we can actually use
                    const availableSpace = maxCharCount - (beforeSelection.length + afterSelection.length);
                    const truncatedPaste = pastedText.slice(0, Math.max(0, availableSpace));
                    const truncatedValue = beforeSelection + truncatedPaste + afterSelection;

                    // Call the callback if provided
                    if (onCharLimitExceed) {
                      console.log("[CMEditor] Calling onCharLimitExceed with truncated value");
                      onCharLimitExceed(wouldBeValue, truncatedValue);
                    }

                    // Insert the truncated paste with safe selection points
                    viewRef.current.dispatch({
                      changes: {
                        from: safeFrom,
                        to: safeTo,
                        insert: truncatedPaste,
                      },
                      selection: { anchor: safeFrom + truncatedPaste.length },
                    });
                    console.log("[CMEditor] Inserted truncated paste:", truncatedPaste);
                  } else {
                    console.log("[CMEditor] Inserting full pasted text");
                    // If within limits, just insert the pasted text with safe selection points
                    viewRef.current.dispatch({
                      changes: {
                        from: safeFrom,
                        to: safeTo,
                        insert: pastedText,
                      },
                      selection: { anchor: safeFrom + pastedText.length },
                    });
                  }
                } else {
                  console.warn("[CMEditor] No clipboard data available");
                }
                return true; // Prevent default paste behavior
              }
              console.log("[CMEditor] No maxCharCount, allowing default paste");
              return false;
            },
            blur: () => {
              if (onBlur) {
                onBlur({ target: { value: viewRef.current?.state?.doc?.toString() || "" } });
              }
              return false;
            },
            keydown: (event) => {
              if (onKeyDown) {
                onKeyDown(event);
              }
              return false;
            },
          })
        ),

        // Custom autocompletion in a compartment for easy reconfiguration
        autocompleteCompartment.of(menuAutocompletion(enhancedSuggestions)),
        categoryField,
        menuHeaderPlugin,
        openPickerOnClick,

        // Underlines for broken {{ }} tags, and clickable timezone / format values
        templateConfigCompartment.of(templateConfigFacet.of(buildTemplateConfig(enhancedSuggestions, validate))),
        templateIssuesField,

        // Update parent on changes - in a compartment so it can be reconfigured when onChange changes
        changeListenerCompartment.of(
          EditorView.updateListener.of((update) => {
            if (update.docChanged) {
              const newValue = update.state?.doc?.toString() || "";

              // Check if we're at or exceeding the character limit
              if (maxCharCount !== undefined && newValue.length > maxCharCount) {
                const truncatedValue = newValue.slice(0, maxCharCount);

                // Call the callback if provided
                if (onCharLimitExceed) {
                  onCharLimitExceed(newValue, truncatedValue);
                }

                // Prevent the change by reverting to the truncated value
                update.view.dispatch({
                  changes: {
                    from: 0,
                    to: update.state.doc.length,
                    insert: truncatedValue,
                  },
                });
                onChange(truncatedValue);
                return;
              }

              if (newValue !== value) {
                onChange(newValue);

                // Check if we should show suggestions after any document change
                if (update.transactions.some((tr) => tr.isUserEvent("input.type") || tr.isUserEvent("delete"))) {
                  setTimeout(() => {
                    if (viewRef.current) {
                      checkForVariableStart(viewRef.current);
                    }
                  }, 10);
                }
              }
            }
          })
        ),

        // Custom keymap for autocompletion and checking for {{ after deleting
        keymap.of([
          {
            key: "{",
            run: (view) => {
              const from = view.state.selection.main.from;
              const textBefore = view.state.doc.sliceString(Math.max(0, from - 1), from);

              if (textBefore === "{") {
                // Show suggestions immediately when {{ is typed
                setTimeout(() => startCompletion(view), 0);
              }
              return false;
            },
          },
          {
            key: "Backspace",
            run: (view) => {
              // After handling backspace normally, check if we're at a {{ position
              setTimeout(() => checkForVariableStart(view), 10);
              return false; // Don't actually handle the key, let default handler run
            },
          },
          {
            key: "Delete",
            run: (view) => {
              // After handling delete normally, check if we're at a {{ position
              setTimeout(() => checkForVariableStart(view), 10);
              return false; // Don't actually handle the key, let default handler run
            },
          },
        ]),

        // Also add a keymap to prevent input when at character limit
        keymap.of([
          {
            key: "Enter",
            run: (view) => {
              if (maxCharCount !== undefined && view.state.doc.length >= maxCharCount) {
                return true; // Prevent input when at character limit
              }
              // ... rest of Enter key handling
              return false;
            },
          },
          {
            any: (view, event) => {
              if (maxCharCount !== undefined && view.state.doc.length >= maxCharCount && event.key.length === 1 && !event.ctrlKey && !event.metaKey) {
                return true; // Prevent regular character input when at limit
              }
              return false;
            },
          },
        ]),

        // Add strict input handling for paste and other inputs
        EditorView.inputHandler.of((view, from, to, text) => {
          console.log("[CMEditor] Input handler called with text:", text);
          if (maxCharCount === undefined) {
            console.log("[CMEditor] No maxCharCount in strict input handler");
            return false;
          }

          const currentContent = view.state.doc.toString();
          const beforeSelection = currentContent.slice(0, from);
          const afterSelection = currentContent.slice(to);
          const wouldBeContent = beforeSelection + text + afterSelection;
          console.log("[CMEditor] Would be content length:", wouldBeContent.length, "maxCharCount:", maxCharCount);

          if (wouldBeContent.length > maxCharCount) {
            console.log("[CMEditor] Content would exceed maxCharCount");
            // Calculate how much we can actually insert
            const availableSpace = maxCharCount - (beforeSelection.length + afterSelection.length);
            if (availableSpace <= 0) {
              console.log("[CMEditor] No space available for input");
              if (onCharLimitExceed) {
                onCharLimitExceed(wouldBeContent, currentContent);
              }
              return true; // Prevent any input
            }

            const truncatedText = text.slice(0, availableSpace);
            console.log("[CMEditor] Using truncated text:", truncatedText);
            if (onCharLimitExceed) {
              onCharLimitExceed(wouldBeContent, beforeSelection + truncatedText + afterSelection);
            }

            // Manually insert the truncated text and position cursor at end of insertion
            view.dispatch({
              changes: { from, to, insert: truncatedText },
              selection: { anchor: from + truncatedText.length },
            });
            console.log("[CMEditor] Dispatched truncated text changes");
            return true;
          }
          console.log("[CMEditor] Content within limits, allowing default handling");
          return false;
        }),

        // Prevent paste event from bypassing our input handler
        EditorView.domEventHandlers({
          paste: (event) => {
            console.log("[CMEditor] Paste event triggered in input handler");
            if (maxCharCount !== undefined) {
              console.log("[CMEditor] Handling paste in input handler with maxCharCount:", maxCharCount);
              event.preventDefault();
              const clipboardData = event.clipboardData;
              if (clipboardData && viewRef.current) {
                const text = clipboardData.getData("text");
                console.log("[CMEditor] Got text from clipboard:", text);
                const selection = viewRef.current.state.selection.main;
                console.log("[CMEditor] Current selection:", { from: selection.from, to: selection.to });

                // Let our input handler deal with the actual insertion
                viewRef.current.dispatch({
                  changes: {
                    from: selection.from,
                    to: selection.to,
                    insert: text,
                  },
                  selection: { anchor: selection.from + text.length },
                });
                console.log("[CMEditor] Dispatched paste changes");
              } else {
                console.warn("[CMEditor] No clipboard data or view reference available");
              }
              return true;
            }
            console.log("[CMEditor] No maxCharCount in input handler, allowing default paste");
            return false;
          },
          // blur and keydown are handled only in eventHandlersCompartment, which is reconfigured when the props
          // change. Handlers here are created once at mount, so a copy here would call the first render's
          // onBlur/onKeyDown on every event, on top of the current ones.
        }),

        // Add a state field to enforce the character limit
        StateField.define({
          create: () => null,
          update: (value, tr) => {
            if (maxCharCount === undefined) return null;

            if (tr.docChanged) {
              const newContent = tr.newDoc.toString();
              if (newContent.length > maxCharCount) {
                // If somehow the content exceeds the limit, truncate it
                setTimeout(() => {
                  if (viewRef.current) {
                    const truncated = newContent.slice(0, maxCharCount);
                    if (onCharLimitExceed) {
                      onCharLimitExceed(newContent, truncated);
                    }
                    const lastValidCursor = Math.min(tr.selection?.main.head || 0, maxCharCount);
                    viewRef.current.dispatch({
                      changes: {
                        from: 0,
                        to: tr.newDoc.length,
                        insert: truncated,
                      },
                      selection: { anchor: lastValidCursor },
                    });
                  }
                }, 0);
              }
            }
            return null;
          },
        }),
      ];

      const state = EditorState.create({
        doc: value,
        extensions: baseExtensions,
      });

      const view = new EditorView({
        state,
        parent: editorRef.current,
      });

      viewRef.current = view;
      setIsInitialized(true);

      // Add global event listener to handle clicks on autocomplete links
      const handleTooltipClick = (e: MouseEvent) => {
        // Find if the clicked element is a link inside our autocomplete tooltip
        const target = e.target as HTMLElement;
        if (target.tagName === "A" && target.closest(".cm-tooltip-autocomplete")) {
          // If it's our link, prevent the default CodeMirror behavior
          e.preventDefault();
          e.stopPropagation();
        }
      };

      // Add the event listener to the document
      document.addEventListener("mousedown", handleTooltipClick, true);

      return () => {
        document.removeEventListener("mousedown", handleTooltipClick, true);
        view.destroy();
        viewRef.current = null;
        initializedRef.current = false;
      };
    }, []);

    // Update change handler when it changes
    useEffect(() => {
      if (!viewRef.current || !isInitialized) return;

      const newChangeListener = EditorView.updateListener.of((update) => {
        if (update.docChanged) {
          const newValue = update.state?.doc?.toString() || "";
          if (newValue !== value) {
            onChange(newValue);

            // Check if we should show suggestions after any document change
            if (update.transactions.some((tr) => tr.isUserEvent("input.type") || tr.isUserEvent("delete"))) {
              setTimeout(() => {
                if (viewRef.current) {
                  checkForVariableStart(viewRef.current);
                }
              }, 10);
            }
          }
        }
      });

      viewRef.current.dispatch({
        effects: changeListenerCompartment.reconfigure(newChangeListener),
      });
    }, [onChange, value, isInitialized]);

    // Update event handlers when they change
    useEffect(() => {
      if (!viewRef.current || !isInitialized) return;

      const newEventHandlers = EditorView.domEventHandlers({
        blur: () => {
          if (onBlur) {
            onBlur({ target: { value: viewRef.current?.state?.doc?.toString() || "" } });
          }
          return false;
        },
        keydown: (event) => {
          if (onKeyDown) {
            onKeyDown(event);
          }
          return false;
        },
      });

      viewRef.current.dispatch({
        effects: eventHandlersCompartment.reconfigure(newEventHandlers),
      });
    }, [onBlur, onKeyDown, isInitialized]);

    // Update suggestions using compartment when they change
    useEffect(() => {
      if (!viewRef.current || !isInitialized) return;

      const newAutocomplete = menuAutocompletion(enhancedSuggestions);

      // Update only the autocompletion part using the compartment
      viewRef.current.dispatch({
        effects: [
          autocompleteCompartment.reconfigure(newAutocomplete),
          templateConfigCompartment.reconfigure(templateConfigFacet.of(buildTemplateConfig(enhancedSuggestions, validate))),
        ],
      });
    }, [enhancedSuggestions, validate, isInitialized]); // Only when suggestions change

    // Update content when value prop changes with safer selection handling
    useEffect(() => {
      if (!viewRef.current || !isInitialized) return;

      const currentValue = viewRef.current.state?.doc?.toString() || "";
      if (value !== currentValue) {
        // Check if autocompletion is currently active
        const autocompleteActive = viewRef.current.dom.querySelector(".cm-tooltip-autocomplete") !== null;

        // Calculate a safe cursor position to prevent RangeError
        const safePos = Math.min(value?.length || 0, viewRef.current.state?.doc?.length || 0);

        viewRef.current.dispatch({
          changes: {
            from: 0,
            to: viewRef.current.state?.doc?.length || 0,
            insert: value || "",
          },
          // Use a safer selection
          selection: { anchor: safePos },
          scrollIntoView: true,
        });

        // If autocompletion was active, restore it after the update
        if (autocompleteActive) {
          // Use setTimeout to ensure the update has completed
          setTimeout(() => {
            if (viewRef.current) {
              startCompletion(viewRef.current);
            }
          }, 10);
        }
      }
    }, [value, isInitialized]);

    // Apply single-line styling when multiLine is false
    useEffect(() => {
      if (!viewRef.current || !isInitialized) return;

      // Add or remove single-line-input class based on multiLine prop
      const editorElement = viewRef.current.dom;
      if (editorElement) {
        if (multiLine === false) {
          editorElement.classList.add("cm-single-line");

          // Force additional styling by applying inline styles if needed
          editorElement.style.height = "40px";
          editorElement.style.minHeight = "40px";
          editorElement.style.maxHeight = "40px";

          // Find the scroller element and force its style
          const scroller = editorElement.querySelector(".cm-scroller");
          if (scroller) {
            (scroller as HTMLElement).style.height = "40px";
            (scroller as HTMLElement).style.minHeight = "40px";
            (scroller as HTMLElement).style.maxHeight = "40px";
            (scroller as HTMLElement).style.overflowY = "hidden";
          }

          // Find the content element and force its style
          const content = editorElement.querySelector(".cm-content");
          if (content) {
            (content as HTMLElement).style.height = "40px";
            (content as HTMLElement).style.minHeight = "40px";
            (content as HTMLElement).style.maxHeight = "40px";
            (content as HTMLElement).style.whiteSpace = "pre";
          }
        } else {
          editorElement.classList.remove("cm-single-line");
          editorElement.style.height = "";
          editorElement.style.minHeight = "";
          editorElement.style.maxHeight = "";

          // Reset styles of child elements
          const scroller = editorElement.querySelector(".cm-scroller");
          if (scroller) {
            (scroller as HTMLElement).style.height = "";
            (scroller as HTMLElement).style.minHeight = "";
            (scroller as HTMLElement).style.maxHeight = "";
            (scroller as HTMLElement).style.overflowY = "";
          }

          const content = editorElement.querySelector(".cm-content");
          if (content) {
            (content as HTMLElement).style.height = "";
            (content as HTMLElement).style.minHeight = "";
            (content as HTMLElement).style.maxHeight = "";
            (content as HTMLElement).style.whiteSpace = "";
          }
        }
      }
    }, [multiLine, isInitialized]);

    return <EditorContainer className={`${className || ""} ${multiLine === false ? "single-line" : ""} ${wordBreak ? "word-break" : ""}`} ref={editorRef} onClick={handleContainerClick} />;
  }),
  (prevProps, nextProps) => {
    // Custom comparison function to determine if re-render is needed
    return (
      prevProps.value === nextProps.value &&
      prevProps.className === nextProps.className &&
      prevProps.placeholder === nextProps.placeholder &&
      prevProps.onBlur === nextProps.onBlur &&
      prevProps.onChange === nextProps.onChange &&
      prevProps.onKeyDown === nextProps.onKeyDown &&
      prevProps.multiLine === nextProps.multiLine &&
      prevProps.wordBreak === nextProps.wordBreak &&
      JSON.stringify(prevProps.suggestions) === JSON.stringify(nextProps.suggestions) &&
      prevProps.maxCharCount === nextProps.maxCharCount &&
      prevProps.validate === nextProps.validate
    );
  }
);

const EditorContainer = styled.div`
  .cm-focused {
    border: none;
    outline: none;
  }
  .cm-scroller {
    font-family: inherit;
  }
  .cm-editor {
  }

  /* Cursor styling */
  && .cm-content {
    caret-color: hsl(var(--foreground)) !important;
  }

  /* Word break styling */
  &.word-break {
    .cm-variable-highlight {
      word-break: break-all;
    }

    .cm-line.cm-line.cm-line {
      word-break: break-all;
    }
  }

  /* Single-line mode styling */
  &.single-line {
    height: 40px;
    min-height: 40px;
    max-height: 40px;

    .cm-editor {
      height: 40px;
      min-height: 40px;
      max-height: 40px;
      line-height: 38px; /* Slightly less than height to account for borders */
      overflow-x: auto;
      overflow-y: hidden;
    }

    .cm-scroller {
      height: 40px;
      min-height: 40px;
      max-height: 40px;
      overflow-x: auto;
      overflow-y: hidden;
      white-space: pre; /* Changed from nowrap to pre to better handle spaces */
      scrollbar-width: none; /* Firefox */
      &::-webkit-scrollbar {
        display: none; /* Chrome, Safari, Edge */
      }
    }

    .cm-content {
      height: 40px;
      min-height: 40px;
      max-height: 40px;
      overflow-x: auto;
      overflow-y: hidden;
      white-space: pre !important; /* Changed from nowrap to pre to better handle spaces */
      padding: 0px;
    }

    .cm-line {
      white-space: pre !important; /* Changed from nowrap to pre to better handle spaces */
      display: inline-block;
      height: 38px;
      line-height: 38px;
      padding-top: 0 !important;
      padding-bottom: 0 !important;
    }

    /* Override any line wrapping */
    .cm-lineWrapping {
      white-space: pre !important; /* Changed from nowrap to pre */
    }
  }

  /* Class applied directly to CodeMirror's DOM element */
  .cm-single-line {
    height: 40px;
    min-height: 40px;
    max-height: 40px;

    .cm-content {
      overflow-x: auto;
      overflow-y: hidden;
      white-space: pre !important;
      height: 40px;
      min-height: 40px;
      max-height: 40px;
      padding: 0px;
    }

    .cm-scroller {
      height: 40px;
      min-height: 40px;
      max-height: 40px;
      overflow-x: auto;
      overflow-y: hidden;
      white-space: pre !important;
    }

    .cm-line {
      white-space: pre !important;
      display: inline-block;
      height: 38px;
      line-height: 38px;
      padding-top: 0 !important;
      padding-bottom: 0 !important;
    }

    /* Force disable line wrapping in single-line mode */
    &.cm-lineWrapping {
      white-space: pre !important;
    }
  }

  .cm-variable-highlight {
    background-color: hsl(var(--primary) / 0.1);
    border-radius: 2px;
    color: hsl(var(--primary));
    padding: 0 2px;
    /* font-weight: 500; */
  }

  /* Broken {{ }} tags (hover shows the reason) */
  .cm-template-error {
    color: hsl(0 72% 45%);
    background-color: hsl(0 84% 60% / 0.12);
    border-radius: 2px;
    text-decoration: underline wavy hsl(0 84% 60%);
    text-decoration-skip-ink: none;
    text-underline-offset: 3px;
  }
  .cm-template-warning {
    color: hsl(30 90% 38%);
    background-color: hsl(38 92% 50% / 0.12);
    border-radius: 2px;
    text-decoration: underline wavy hsl(38 92% 50%);
    text-decoration-skip-ink: none;
    text-underline-offset: 3px;
  }
  /* A wrong variable shows red even though it's also clickable */
  .cm-template-error .cm-picker-value,
  .cm-template-error.cm-picker-value {
    border-bottom-color: hsl(0 84% 60% / 0.6);
  }

  /* timezone='…' / format='…' values open a picker on click */
  .cm-picker-value {
    cursor: pointer;
    border-bottom: 1px dashed hsl(var(--primary) / 0.6);
    border-radius: 2px;

    &:hover {
      background-color: hsl(var(--primary) / 0.15);
      border-bottom-style: solid;
    }
  }

  .cm-placeholder {
    color: hsl(var(--foreground) / 0.5);
    pointer-events: none;
    position: absolute;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    max-width: 100%;
  }

  .cm-tooltip {
    background-color: hsl(var(--background));
    border: 1px solid hsl(var(--border));
    border-radius: 4px;
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.15);
    max-height: 300px;
    overflow-y: auto;
    z-index: 1000;
  }
  .cm-tooltip.cm-tooltip-autocomplete > ul {
    font-family: inherit;
    white-space: pre-wrap;
  }

  && .cm-tooltip.cm-tooltip-autocomplete {
    max-height: none;
    overflow: hidden;
    display: flex;
    flex-direction: column;
    width: 360px;
    max-width: calc(100vw - 24px);
    border-radius: 8px;
  }

  .cm-menu-header {
    padding: 8px 8px 6px;
    border-bottom: 1px solid hsl(var(--border));
    background-color: hsl(var(--background));
  }

  .cm-menu-search {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 5px 8px;
    border: 1px solid hsl(var(--border));
    border-radius: 6px;
    font-size: 13px;
    color: hsl(var(--foreground) / 0.5);

    svg {
      flex-shrink: 0;
    }
  }

  .cm-menu-query {
    flex: 1;
    color: hsl(var(--foreground));
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .cm-menu-placeholder {
    flex: 1;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .cm-menu-count {
    font-size: 11px;
    padding: 0 6px;
    border-radius: 9999px;
    background-color: hsl(var(--foreground) / 0.06);
  }

  .cm-menu-chips-row {
    position: relative;
    margin-top: 6px;
  }

  .cm-menu-chips-arrow {
    position: absolute;
    top: 0;
    bottom: 0;
    z-index: 1;
    width: 28px;
    padding: 0;
    border: none;
    font: inherit;
    font-size: 18px;
    line-height: 1;
    color: hsl(var(--foreground) / 0.7);
    cursor: pointer;

    &:hover {
      color: hsl(var(--primary));
    }

    &[hidden] {
      display: none;
    }
  }

  .cm-menu-chips-arrow-left {
    left: 0;
    text-align: left;
    background: linear-gradient(to right, hsl(var(--background)) 55%, transparent);
  }

  .cm-menu-chips-arrow-right {
    right: 0;
    text-align: right;
    background: linear-gradient(to left, hsl(var(--background)) 55%, transparent);
  }

  .cm-menu-chips {
    display: flex;
    gap: 4px;
    overflow-x: auto;
    scrollbar-width: none;

    &::-webkit-scrollbar {
      display: none;
    }
  }

  .cm-menu-chip {
    flex-shrink: 0;
    font: inherit;
    font-size: 12px;
    line-height: 1;
    padding: 5px 8px;
    border: 1px solid hsl(var(--border));
    border-radius: 9999px;
    background: transparent;
    color: hsl(var(--foreground) / 0.7);
    cursor: pointer;

    &:hover {
      background-color: hsl(var(--primary) / 0.08);
    }
  }

  .cm-menu-chip-active {
    border-color: hsl(var(--primary));
    background-color: hsl(var(--primary) / 0.1);
    color: hsl(var(--primary));
  }

  .cm-menu-hint {
    margin-top: 4px;
    font-size: 11px;
    color: hsl(var(--foreground) / 0.5);
  }

  .cm-tooltip-autocomplete {
    & > ul {
      font-family: inherit;
      max-height: 320px;
      width: 100%;
      min-width: 0;
      overflow-y: auto;
      padding: 4px 0;
      white-space: pre-wrap;
    }

    & > ul > completion-section {
      display: block;
      position: sticky;
      top: 0;
      z-index: 1;
      padding: 6px 10px 4px;
      font-size: 11px;
      font-weight: 600;
      letter-spacing: 0.02em;
      text-transform: uppercase;
      color: hsl(var(--foreground) / 0.5);
      background-color: hsl(var(--background));
      border-bottom: none;
    }

    .cm-suggestion-meta {
      font-size: 12px;
      color: hsl(var(--foreground) / 0.55);
      white-space: nowrap;
      font-variant-numeric: tabular-nums;
    }

    .cm-suggestion-format .cm-suggestion-meta {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 11px;
    }

    .cm-suggestion-badge {
      font-size: 11px;
      padding: 1px 6px;
      border-radius: 4px;
      white-space: nowrap;
      color: hsl(var(--foreground) / 0.6);
      background-color: hsl(var(--foreground) / 0.06);
    }

    .cm-suggestion-current-tag {
      margin-left: 6px;
      font-size: 10px;
      padding: 1px 5px;
      border-radius: 4px;
      vertical-align: 1px;
      color: hsl(var(--primary));
      background-color: hsl(var(--primary) / 0.1);
    }

    .cm-completionLabel {
      padding: 0 8px;
      font-weight: 500;
      display: none; /* Hide default label */
    }

    .cm-completionDetail {
      display: none; /* Hide default detail */
    }

    .cm-suggestion-item {
      padding: 8px 10px;
      border-bottom: 1px solid #f0f0f0;
      display: flex;
      justify-content: space-between;
      align-items: flex-start;

      &:last-child {
        border-bottom: none;
      }
    }

    .cm-suggestion-left {
      flex: 1;
      min-width: 0;
      overflow-wrap: anywhere;
    }

    .cm-suggestion-right {
      margin-left: 8px;
      display: flex;
      align-items: center;
      gap: 6px;
      flex-shrink: 0;

      a {
        font-size: 12px;
        color: hsl(var(--primary));
        text-decoration: none;
        padding: 2px 6px;
        border-radius: 4px;
        background-color: hsl(var(--primary) / 0.1);

        &:hover {
          background-color: hsl(var(--primary) / 0.2);
        }
      }
    }

    .cm-suggestion-label {
      color: hsl(var(--foreground) / 0.9);
      font-size: 14px;
      margin-bottom: 2px;
      font-weight: normal;
    }

    .cm-suggestion-description {
      font-size: 12px;
      color: hsl(var(--foreground) / 0.6);
      margin-bottom: 2px;
      white-space: pre-wrap;
    }

    .cm-suggestion-link {
      font-size: 11px;
      color: #1890ff;
      text-decoration: underline;
    }

    .cm-suggestion-info {
      padding: 8px;
      font-size: 13px;
      line-height: 1.4;

      a {
        color: #1890ff;
        text-decoration: underline;
      }

      strong {
        display: block;
        margin-bottom: 4px;
        color: #1890ff;
      }
    }

    li {
      padding: 0;
      &:hover {
        background-color: hsl(var(--primary) / 0.1);
      }
      &[aria-selected] {
        background-color: hsl(var(--primary) / 0.1);
      }
    }
  }

  .cm-tooltip-autocomplete li:hover {
    background-color: hsl(var(--primary) / 0.1);
  }
  && .cm-tooltip-autocomplete ul li[aria-selected] {
    background-color: hsl(var(--primary) / 0.1);
  }
`;
