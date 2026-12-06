/**
 * Called after a note is saved or deleted, so clients that are listening can
 * refresh their resource list. index.ts supplies it (it owns the MCP handler and
 * its notify controls); the tools only know "the notes changed".
 */
export type NotesChanged = () => void;
