import { autocompletion } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { MariaSQL, MSSQL, MySQL, PostgreSQL, sql, SQLite, StandardSQL, type SQLDialect } from "@codemirror/lang-sql";
import { syntaxHighlighting } from "@codemirror/language";
import { Annotation, Compartment, EditorState, Prec, type Extension } from "@codemirror/state";
import { EditorView, keymap, placeholder as placeholderText } from "@codemirror/view";
import { classHighlighter } from "@lezer/highlight";
import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { DbDialect, SchemaInfo } from "../sequel/model.ts";
import { completionSchemaOf } from "./sql-completion.ts";
import type { OutsideEdit } from "./useConnectionDraft.ts";

export interface SqlEditorHandle {
  /** The selected SQL when some is selected, otherwise all of it. */
  sqlToRun(): string;
  blur(): void;
}

interface SqlEditorProps {
  handle: RefObject<SqlEditorHandle | null>;
  /** The connection the SQL belongs to; another one starts the editor afresh, with an undo history of its own. */
  connectionId: string;
  sql: string;
  outsideEdit: OutsideEdit | null;
  dialect: DbDialect;
  schema: SchemaInfo | null;
  placeholder: string;
  onType(sql: string): void;
  onRun(): void;
  onExplain(): void;
  onSelectionChange(hasSelection: boolean): void;
}

const LANGUAGE_DIALECTS: Record<DbDialect, SQLDialect> = {
  postgres: PostgreSQL,
  mysql: MySQL,
  mariadb: MariaSQL,
  sqlite: SQLite,
  libsql: SQLite,
  mssql: MSSQL,
  // DuckDB follows PostgreSQL's syntax, ClickHouse's is close to standard SQL, and Impala uses backtick quoting like MySQL; lang-sql has none of them.
  duckdb: PostgreSQL,
  clickhouse: StandardSQL,
  impala: MySQL,
};

const fromOutside = Annotation.define<true>();

const editorChrome = EditorView.theme({
  "&": { height: "100%", color: "inherit", backgroundColor: "transparent", fontSize: "12.5px" },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": { fontFamily: "inherit", lineHeight: "1.5" },
  ".cm-content": { padding: "9px 0", caretColor: "currentColor" },
  ".cm-line": { padding: "0 11px" },
  ".cm-placeholder": { color: "var(--mirador-muted, light-dark(#6b7280, #9097a6))" },
  ".cm-tooltip": {
    color: "var(--mirador-text, light-dark(#1a1c1e, #e8eaef))",
    backgroundColor: "var(--mirador-panel, light-dark(#f2f4f8, #171a21))",
    border: "1px solid var(--mirador-border, light-dark(#dce1ea, #282d39))",
  },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected]": {
    color: "#ffffff",
    backgroundColor: "var(--mirador-accent, #4f46e5)",
  },
  ".cm-completionDetail": { color: "var(--mirador-muted, light-dark(#6b7280, #9097a6))" },
  ".cm-tooltip-autocomplete li[aria-selected] .cm-completionDetail": { color: "inherit", opacity: "0.8" },
});

function sqlLanguage(dialect: DbDialect, schema: SchemaInfo | null): Extension {
  const completion = schema ? completionSchemaOf(schema) : null;
  return sql({
    dialect: LANGUAGE_DIALECTS[dialect],
    schema: completion?.namespace,
    defaultSchema: completion?.defaultSchema,
    upperCaseKeywords: true,
  });
}

function selectedOrAll(state: EditorState): string {
  const { main } = state.selection;
  return main.empty ? state.doc.toString() : state.sliceDoc(main.from, main.to);
}

/** The Sequel tab's SQL editor: highlighting, keyword, table and column completion, ⌘↵ to run and ⇧⌘↵ to explain. */
export function SqlEditor(props: SqlEditorProps) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const [language] = useState(() => new Compartment());
  const latest = useRef(props);
  latest.current = props;
  const shownConnection = useRef(props.connectionId);
  const appliedOutsideEdit = useRef(props.outsideEdit);

  const stateFor = (doc: string) =>
    EditorState.create({
      doc,
      extensions: [
        history(),
        Prec.highest(
          keymap.of([
            { key: "Mod-Enter", run: () => (latest.current.onRun(), true) },
            { key: "Shift-Mod-Enter", run: () => (latest.current.onExplain(), true) },
          ]),
        ),
        keymap.of([...defaultKeymap, ...historyKeymap]),
        autocompletion(),
        syntaxHighlighting(classHighlighter),
        language.of(sqlLanguage(latest.current.dialect, latest.current.schema)),
        placeholderText(latest.current.placeholder),
        EditorView.lineWrapping,
        EditorView.contentAttributes.of({ "aria-label": "SQL" }),
        EditorView.updateListener.of((update) => {
          const typed = update.docChanged && !update.transactions.some((transaction) => transaction.annotation(fromOutside));
          if (typed) latest.current.onType(update.state.doc.toString());
          if (update.selectionSet || update.docChanged) latest.current.onSelectionChange(!update.state.selection.main.empty);
        }),
        editorChrome,
      ],
    });

  useLayoutEffect(() => {
    view.current = new EditorView({ parent: host.current!, state: stateFor(latest.current.sql) });
    latest.current.onSelectionChange(false);
    return () => view.current?.destroy();
  }, []);

  useLayoutEffect(() => {
    if (!view.current || shownConnection.current === props.connectionId) return;
    shownConnection.current = props.connectionId;
    appliedOutsideEdit.current = props.outsideEdit;
    view.current.setState(stateFor(props.sql));
    props.onSelectionChange(false);
  }, [props.connectionId]);

  useLayoutEffect(() => {
    const edit = props.outsideEdit;
    if (!view.current || !edit || appliedOutsideEdit.current === edit) return;
    appliedOutsideEdit.current = edit;
    view.current.dispatch({
      changes: { from: 0, to: view.current.state.doc.length, insert: edit.sql },
      selection: { anchor: edit.sql.length },
      annotations: fromOutside.of(true),
    });
  }, [props.outsideEdit]);

  useEffect(() => {
    view.current?.dispatch({ effects: language.reconfigure(sqlLanguage(props.dialect, props.schema)) });
  }, [props.dialect, props.schema]);

  useImperativeHandle(
    props.handle,
    () => ({
      sqlToRun: () => (view.current ? selectedOrAll(view.current.state) : latest.current.sql),
      blur: () => {
        const content = view.current?.contentDOM;
        content?.blur();
        // WebKit applies keys pressed elsewhere to a page selection left inside the editor, even once it lost focus.
        const pageSelection = document.getSelection();
        if (content && pageSelection?.anchorNode && content.contains(pageSelection.anchorNode)) pageSelection.removeAllRanges();
      },
    }),
    [],
  );

  return <div ref={host} className="sql-editor mono" />;
}
