export interface CablesPatchInstance {
  setVariable(name: string, val: unknown): void;
  setVarValue(name: string, val: unknown, type?: string): void;
  getVar(name: string): {
    getValue(): unknown;
    setValue(v: unknown): void;
    on(event: string, fn: (v: unknown) => void): void;
  } | null;
  dispose?(): void;
  pause?(): void;
  resume?(): void;
  config?: Record<string, (...args: unknown[]) => unknown>;
}

export function loadCablesScript(patchDir?: string): Promise<unknown>;

export function createCablesPatch(options: {
  glCanvas: HTMLCanvasElement;
  patchDir?: string;
  variables?: Record<string, unknown>;
  onPatchLoaded?: (patch: CablesPatchInstance) => void;
  onFinishedLoading?: (patch: CablesPatchInstance) => void;
  onError?: (err: unknown) => void;
}): CablesPatchInstance;
