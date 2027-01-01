declare module "solc" {
  interface Compiler {
    version(): string;
    compile(input: string): string;
  }
  const solc: Compiler & { setupMethods(soljson: unknown): Compiler };
  export default solc;
}
