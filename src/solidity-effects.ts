// What a function of a compiled Solidity contract does, read from the compiler's syntax tree: the state it writes, the contracts it
// calls, and the operations that move value or hand control away. It follows internal calls, modifiers, inheritance and library calls
// and binds each parameter to the part a declaration says it plays, so two functions can be compared by what they touch. It reads
// the tree and never runs code, and whatever it cannot resolve it reports as unresolved, never as harmless. Pure.

/** A syntax tree node as solc writes it: `nodeType` and `id` are always there, the rest depends on the type. */
export interface Node { nodeType: string; id: number; [key: string]: any }

export type Violation =
  | "sends-value" | "low-level-call" | "delegatecall" | "library-delegatecall" | "selfdestruct" | "creates-contract" | "reads-calldata"
  | "writes-storage-directly";

/** A path into contract storage: the variable, then `[index]` and `.member` steps, each index written in the parts the function was bound to. */
export interface Access {
  rootId: number;
  root: string;
  steps: string[];
  text: string;
}

/** An expression in the normal form two functions are compared in: `#name`, `#signer`, `zero`, or a path (`access`). */
export interface Val {
  text: string;
  access?: Access;
}

export interface Write {
  access: Access;
  value: string;
  /** Inside the token bookkeeping of a mint or a burn, which a name system's wrapper does by definition. */
  inToken: boolean;
}

export interface ExternalCall {
  /** The contract called, as a lower-case address, when the code names one that cannot change. */
  target: string | undefined;
  selector: string;
  mutability: string;
  args: Val[];
}

export interface TokenCall {
  fn: string;
  args: Val[];
}

export interface Summary {
  writes: Write[];
  reads: Access[];
  calls: ExternalCall[];
  tokenCalls: TokenCall[];
  violations: { kind: Violation; where: string }[];
  unresolved: string[];
  returns: Val[];
  /** Every normalised expression the function touches, to see which declared parts it uses at all. */
  seen: Set<string>;
}

const TOKEN_FUNCTIONS: ReadonlySet<string> = new Set(["_mint", "_safeMint", "_burn"]);
const MAX_DEPTH = 12;
const BUILTIN_FROM = 4294967000;
const ASSEMBLY_VIOLATIONS: Readonly<Record<string, Violation>> = {
  call: "low-level-call", callcode: "low-level-call", staticcall: "low-level-call", delegatecall: "delegatecall",
  selfdestruct: "selfdestruct", create: "creates-contract", create2: "creates-contract", sstore: "writes-storage-directly",
};
const ADDRESS_MEMBERS: Readonly<Record<string, Violation>> = {
  call: "low-level-call", callcode: "low-level-call", staticcall: "low-level-call", delegatecall: "delegatecall", send: "sends-value", transfer: "sends-value",
};

interface Frame {
  env: Map<number, Val>;
  inToken: boolean;
  fn: string;
  /** The contract the running function is defined in, which `super` is resolved from. */
  scope: number;
}

const typeOf = (node: Node | undefined): string => String(node?.typeDescriptions?.typeString ?? "");
const bare = (typeString: string): string => typeString.replace(/ (memory|calldata|storage pointer|storage ref|payable)$/g, "").replace(/ (memory|calldata|storage pointer|storage ref)/g, "");

export class Analyzer {
  private readonly byId = new Map<number, Node>();
  private readonly lineage: Node[];
  private readonly deployed: Node;

  /** `units` are the source units of the compile, `deployedId` the contract whose code runs. */
  constructor(units: Node[], deployedId: number) {
    const visit = (value: unknown): void => {
      if (Array.isArray(value)) value.forEach(visit);
      else if (typeof value === "object" && value !== null) {
        const node = value as Node;
        if (typeof node.id === "number" && typeof node.nodeType === "string") this.byId.set(node.id, node);
        Object.values(node).forEach(visit);
      }
    };
    units.forEach(visit);
    const deployed = this.byId.get(deployedId);
    if (deployed === undefined || deployed.nodeType !== "ContractDefinition") throw new Error("the contract is not in the compiled sources");
    this.deployed = deployed;
    this.lineage = (deployed.linearizedBaseContracts as number[]).map((id) => this.byId.get(id) as Node);
  }

  node(id: number | undefined): Node | undefined {
    return id === undefined ? undefined : this.byId.get(id);
  }

  /** The function that runs for `selector`: the most derived implementation, or a public state variable's getter. */
  findBySelector(selector: string): Node | undefined {
    const bare8 = selector.replace(/^0x/, "");
    for (const contract of this.lineage) {
      for (const member of contract.nodes as Node[]) {
        if (member.functionSelector !== bare8) continue;
        if (member.nodeType === "FunctionDefinition" && member.implemented === true) return member;
        if (member.nodeType === "VariableDeclaration") return member;
      }
    }
    return undefined;
  }

  /** The functions of `contract` that are defined (not interface or abstract declarations), by name and parameter types. */
  private signatureOf(fn: Node): string {
    return `${fn.name}(${(fn.parameters.parameters as Node[]).map((p) => bare(typeOf(p))).join(",")})`;
  }

  /** The override that runs when code calls `fn` by name inside the deployed contract. */
  private virtual(fn: Node): Node {
    const wanted = this.signatureOf(fn);
    for (const contract of this.lineage) {
      for (const member of contract.nodes as Node[]) {
        if (member.nodeType === "FunctionDefinition" && member.implemented === true && this.signatureOf(member) === wanted) return member;
      }
    }
    return fn;
  }

  /** `super.f()` from a function of `from`: the next implementation after `from` in the deployed contract's order. */
  private superOf(name: string, from: number, argTypes: string): Node | undefined {
    const at = this.lineage.findIndex((contract) => contract.id === from);
    for (const contract of this.lineage.slice(at + 1)) {
      for (const member of contract.nodes as Node[]) {
        if (member.nodeType === "FunctionDefinition" && member.name === name && member.implemented === true && (argTypes === "" || this.signatureOf(member).endsWith(`(${argTypes})`))) return member;
      }
    }
    return undefined;
  }

  /** The roles a function is run with: parameter `i` is `roles[i]`, and the parameter `Val`s are written as that part. */
  run(fn: Node, roles: readonly string[]): Summary {
    const summary: Summary = { writes: [], reads: [], calls: [], tokenCalls: [], violations: [], unresolved: [], returns: [], seen: new Set() };
    if (fn.nodeType === "VariableDeclaration") return summary;
    const env = new Map<number, Val>();
    (fn.parameters.parameters as Node[]).forEach((param, i) => env.set(param.id, { text: roles[i] ?? `l:${param.name}` }));
    this.enter(fn, { env, inToken: false, fn: String(fn.name), scope: fn.scope as number }, summary, 0, [fn.id]);
    return summary;
  }

  /** The path a public state variable's getter reads for the given parts: `mapping(bytes32 => address)` called with `#name` is `s:owners[#name]`. */
  getterPath(variable: Node, roles: readonly string[]): Val | undefined {
    let type = typeOf(variable);
    const steps: string[] = [];
    let at = 0;
    for (;;) {
      const nested = /^mapping\(([^=]+) => (.+)\)$/.exec(type);
      if (nested !== null) {
        const role = roles[at];
        if (role === undefined) return undefined;
        steps.push(`[${role}]`);
        at += 1;
        type = nested[2] as string;
        continue;
      }
      if (/\[\]$/.test(type)) {
        const role = roles[at];
        if (role === undefined) return undefined;
        steps.push(`[${role}]`);
        at += 1;
        type = type.replace(/\[\]$/, "");
        continue;
      }
      break;
    }
    if (at !== roles.length) return undefined;
    const root = String(variable.name);
    const text = `s:${root}${steps.join("")}`;
    return { text, access: { rootId: variable.id, root, steps, text } };
  }

  private enter(fn: Node, frame: Frame, out: Summary, depth: number, stack: number[]): void {
    if (fn.body === undefined || fn.body === null) {
      out.unresolved.push(`no-body:${String(fn.name)}`);
      return;
    }
    for (const invocation of (fn.modifiers ?? []) as Node[]) {
      const target = this.node(invocation.modifierName?.referencedDeclaration);
      if (target === undefined || target.nodeType !== "ModifierDefinition") continue;
      const args = (invocation.arguments ?? []) as Node[];
      const env = new Map(frame.env);
      (target.parameters.parameters as Node[]).forEach((param, i) => {
        const arg = args[i];
        env.set(param.id, arg === undefined ? { text: `l:${param.name}` } : this.bind(param, this.norm(arg, frame, out)));
      });
      this.walk(target.body, { env, inToken: frame.inToken, fn: String(target.name), scope: target.scope as number }, out, depth + 1, stack);
    }
    this.walk(fn.body, frame, out, depth + 1, stack);
  }

  /** A value passed to a parameter: a path stays a path only for a `storage` parameter, which aliases it; any other is a copy. */
  private bind(param: Node, val: Val): Val {
    return param.storageLocation === "storage" || val.access === undefined ? val : { text: val.text };
  }

  private record(out: Summary, val: Val): Val {
    out.seen.add(val.text);
    return val;
  }

  private literal(node: Node): Val {
    const value = String(node.value ?? "");
    if (node.kind === "number") {
      const digits = value.replace(/_/g, "");
      return { text: /^(0|0x0*)$/i.test(digits) ? "zero" : `lit:${digits}` };
    }
    if (node.kind === "bool") return { text: value === "false" ? "zero" : "lit:true" };
    if (node.kind === "string" || node.kind === "unicodeString" || node.kind === "hexString") return { text: value === "" ? "zero" : `lit:${JSON.stringify(value)}` };
    return { text: `lit:${value}` };
  }

  /** `node` in the normal form, and every expression met on the way is recorded in `seen`. */
  norm(node: Node, frame: Frame, out: Summary): Val {
    return this.record(out, this.normalise(node, frame, out));
  }

  private normalise(node: Node, frame: Frame, out: Summary): Val {
    switch (node.nodeType) {
      case "Literal": return this.literal(node);
      case "Identifier": {
        const decl = this.node(node.referencedDeclaration);
        if (decl?.nodeType === "VariableDeclaration") {
          const bound = frame.env.get(decl.id);
          if (bound !== undefined) return bound;
          if (decl.stateVariable === true) {
            if (decl.constant === true && decl.value?.nodeType === "Literal") return this.literal(decl.value);
            const text = `s:${String(decl.name)}`;
            return { text, access: { rootId: decl.id, root: String(decl.name), steps: [], text } };
          }
          return { text: `l:${String(decl.name)}` };
        }
        if (node.name === "this") return { text: "#this" };
        return { text: `n:${String(node.name)}` };
      }
      case "MemberAccess": {
        const base = node.expression as Node;
        if (base.nodeType === "Identifier" && base.name === "msg") {
          if (node.memberName === "sender") return { text: "#signer" };
          if (node.memberName === "data" || node.memberName === "sig") {
            out.violations.push({ kind: "reads-calldata", where: frame.fn });
            return { text: "#calldata" };
          }
          return { text: `msg.${String(node.memberName)}` };
        }
        if (base.nodeType === "Identifier" && base.name === "tx") return { text: `tx.${String(node.memberName)}` };
        if (base.nodeType === "Identifier" && base.name === "block") return { text: `block.${String(node.memberName)}` };
        const inner = this.norm(base, frame, out);
        const text = `${inner.text}.${String(node.memberName)}`;
        if (inner.access === undefined) return { text };
        const steps = [...inner.access.steps, `.${String(node.memberName)}`];
        return { text, access: { ...inner.access, steps, text } };
      }
      case "IndexAccess": {
        const base = this.norm(node.baseExpression as Node, frame, out);
        const index = node.indexExpression === undefined || node.indexExpression === null ? { text: "" } : this.norm(node.indexExpression as Node, frame, out);
        const text = `${base.text}[${index.text}]`;
        if (base.access === undefined) return { text };
        const steps = [...base.access.steps, `[${index.text}]`];
        return { text, access: { ...base.access, steps, text } };
      }
      case "TupleExpression": {
        const components = (node.components as (Node | null)[]).filter((c): c is Node => c !== null);
        return components.length === 1 ? this.norm(components[0] as Node, frame, out) : { text: `tuple(${components.map((c) => this.norm(c, frame, out).text).join(",")})` };
      }
      case "FunctionCall": {
        if (node.kind === "typeConversion") {
          const arg = (node.arguments as Node[])[0];
          return arg === undefined ? { text: "n:conversion" } : this.norm(arg, frame, out);
        }
        const inlined = this.inline(node, frame, out);
        if (inlined !== undefined) return inlined;
        const callee = node.expression as Node;
        return { text: `call:${callee.nodeType === "MemberAccess" ? String(callee.memberName) : String(callee.name ?? "?")}(${(node.arguments as Node[]).map((a) => this.norm(a, frame, out).text).join(",")})` };
      }
      case "BinaryOperation": return { text: `(${this.norm(node.leftExpression as Node, frame, out).text}${String(node.operator)}${this.norm(node.rightExpression as Node, frame, out).text})` };
      case "Conditional": return { text: `cond(${this.norm(node.condition as Node, frame, out).text}?${this.norm(node.trueExpression as Node, frame, out).text}:${this.norm(node.falseExpression as Node, frame, out).text})` };
      case "UnaryOperation": return { text: `${String(node.operator)}${this.norm(node.subExpression as Node, frame, out).text}` };
      default: return { text: `n:${node.nodeType}` };
    }
  }

  /** A call to a function that is one `return` of an expression, read as that expression, so a small getter does not hide the path it reads. */
  private inline(call: Node, frame: Frame, out: Summary): Val | undefined {
    const target = this.targetOf(call, frame, out);
    if (target === undefined || target.kind === "external") return undefined;
    const fn = target.fn;
    const statements = (fn.body?.statements ?? []) as Node[];
    if (statements.length !== 1 || statements[0]?.nodeType !== "Return" || (fn.modifiers ?? []).length > 0) return undefined;
    const expression = statements[0].expression as Node | undefined;
    if (expression === undefined || expression === null) return undefined;
    const env = new Map<number, Val>();
    const args = (call.arguments as Node[]).map((a) => this.norm(a, frame, out));
    const supplied = target.receiver === undefined ? args : [target.receiver, ...args];
    (fn.parameters.parameters as Node[]).forEach((param, i) => env.set(param.id, this.bind(param, supplied[i] ?? { text: `l:${param.name}` })));
    return this.norm(expression, { env, inToken: frame.inToken, fn: String(fn.name), scope: fn.scope as number }, out);
  }

  /** What an internal call lands on, with the receiver of a library function attached with `using for`. */
  private targetOf(call: Node, frame?: Frame, out?: Summary): { fn: Node; kind: "internal" | "library" | "external"; receiver?: Val } | undefined {
    const callee = call.expression as Node;
    if (callee.nodeType === "Identifier") {
      const decl = this.node(callee.referencedDeclaration);
      if (decl?.nodeType !== "FunctionDefinition") return undefined;
      return { fn: this.virtual(decl), kind: "internal" };
    }
    if (callee.nodeType !== "MemberAccess") return undefined;
    const decl = this.node(callee.referencedDeclaration);
    const base = callee.expression as Node;
    if (base.nodeType === "Identifier" && base.name === "super") {
      const found = decl?.nodeType === "FunctionDefinition" && frame !== undefined ? this.superOf(String(decl.name), frame.scope, this.signatureOf(decl).replace(/^[^(]*\(/, "").slice(0, -1)) : undefined;
      return found === undefined ? undefined : { fn: found, kind: "internal" };
    }
    if (decl?.nodeType !== "FunctionDefinition") return undefined;
    const scope = this.node(decl.scope);
    const receiverType = typeOf(base);
    if (/^type\(/.test(receiverType)) return { fn: scope?.contractKind === "library" ? decl : this.virtual(decl), kind: scope?.contractKind === "library" ? "library" : "internal" };
    if (scope?.contractKind === "library") {
      const receiver = frame !== undefined && out !== undefined ? this.norm(base, frame, out) : { text: "n:receiver" };
      return { fn: decl, kind: "library", receiver };
    }
    return { fn: decl, kind: "external" };
  }

  /** The address a contract-typed expression names, when the code fixes it: a conversion of a literal, or a variable set to one and written nowhere else. */
  private addressOf(node: Node): string | undefined {
    if (node.nodeType === "FunctionCall" && node.kind === "typeConversion") {
      const arg = (node.arguments as Node[])[0];
      return arg === undefined ? undefined : this.addressOf(arg);
    }
    if (node.nodeType === "Literal" && node.kind === "number" && /^0x[0-9a-fA-F]{40}$/.test(String(node.value))) return String(node.value).toLowerCase();
    if (node.nodeType === "Identifier") {
      const decl = this.node(node.referencedDeclaration);
      if (decl?.nodeType === "VariableDeclaration" && decl.stateVariable === true && decl.value !== undefined && decl.value !== null && (decl.constant === true || !this.assigned(decl.id))) return this.addressOf(decl.value as Node);
    }
    return undefined;
  }

  private assignments?: Set<number>;

  /** Whether any function of the deployed contract assigns to the state variable `id` (an initial value is not one). */
  private assigned(id: number): boolean {
    if (this.assignments === undefined) {
      const found = new Set<number>();
      const root = (node: Node | undefined): number | undefined => {
        if (node === undefined || node === null) return undefined;
        if (node.nodeType === "Identifier") return node.referencedDeclaration as number;
        if (node.nodeType === "IndexAccess") return root(node.baseExpression as Node);
        if (node.nodeType === "MemberAccess") return root(node.expression as Node);
        if (node.nodeType === "TupleExpression") return undefined;
        return undefined;
      };
      const visit = (value: unknown): void => {
        if (Array.isArray(value)) return value.forEach(visit);
        if (typeof value !== "object" || value === null) return;
        const node = value as Node;
        if (node.nodeType === "Assignment") {
          const left = node.leftHandSide as Node;
          const targets = left.nodeType === "TupleExpression" ? ((left.components as (Node | null)[]).filter((c): c is Node => c !== null)) : [left];
          for (const target of targets) {
            const at = root(target);
            if (at !== undefined) found.add(at);
          }
        }
        if (node.nodeType === "UnaryOperation" && ["delete", "++", "--"].includes(String(node.operator))) {
          const at = root(node.subExpression as Node);
          if (at !== undefined) found.add(at);
        }
        if (node.nodeType === "InlineAssembly") {
          for (const reference of (node.externalReferences ?? []) as { declaration?: number; isSlot?: boolean }[]) {
            if (reference.isSlot === true && reference.declaration !== undefined) found.add(reference.declaration);
          }
          if (/"functionName":\{[^}]*"name":"sstore"/.test(JSON.stringify(node.AST ?? node.yul ?? {}))) found.add(-1);
        }
        Object.values(node).forEach(visit);
      };
      for (const contract of this.lineage) visit(contract.nodes);
      this.assignments = found;
    }
    return this.assignments.has(id) || this.assignments.has(-1);
  }

  private walk(value: unknown, frame: Frame, out: Summary, depth: number, stack: number[]): void {
    if (Array.isArray(value)) {
      for (const item of value) this.walk(item, frame, out, depth, stack);
      return;
    }
    if (typeof value !== "object" || value === null) return;
    const node = value as Node;
    switch (node.nodeType) {
      case "VariableDeclarationStatement": {
        const declarations = (node.declarations as (Node | null)[]).filter((d): d is Node => d !== null);
        if (node.initialValue !== undefined && node.initialValue !== null) {
          const init = node.initialValue as Node;
          this.walk(init, frame, out, depth, stack);
          if (declarations.length === 1) frame.env.set((declarations[0] as Node).id, this.bind(declarations[0] as Node, this.norm(init, frame, out)));
          else declarations.forEach((d) => frame.env.set(d.id, { text: `l:${String(d.name)}` }));
        }
        return;
      }
      case "Assignment": {
        const left = node.leftHandSide as Node;
        const targets = left.nodeType === "TupleExpression" ? (left.components as (Node | null)[]).filter((c): c is Node => c !== null) : [left];
        const rhs = this.norm(node.rightHandSide as Node, frame, out);
        for (const target of targets) {
          const at = this.norm(target, frame, out);
          if (at.access === undefined) continue;
          const kind = node.operator === "=" && left.nodeType !== "TupleExpression" ? rhs.text : left.nodeType === "TupleExpression" ? "tuple" : `compound${String(node.operator)}`;
          out.writes.push({ access: at.access, value: kind, inToken: frame.inToken });
        }
        this.walk([node.leftHandSide, node.rightHandSide], frame, out, depth, stack);
        return;
      }
      case "UnaryOperation": {
        const operator = String(node.operator);
        if (operator === "delete" || operator === "++" || operator === "--") {
          const at = this.norm(node.subExpression as Node, frame, out);
          if (at.access !== undefined) out.writes.push({ access: at.access, value: operator === "delete" ? "zero" : `compound${operator}`, inToken: frame.inToken });
        }
        this.walk(node.subExpression, frame, out, depth, stack);
        return;
      }
      case "FunctionCall":
        this.call(node, frame, out, depth, stack);
        return;
      case "FunctionCallOptions":
        this.walk([node.expression, node.options], frame, out, depth, stack);
        return;
      case "NewExpression":
        out.violations.push({ kind: "creates-contract", where: frame.fn });
        return;
      case "InlineAssembly":
        this.assembly(node.AST ?? node.yul, frame, out);
        return;
      case "Return":
        if (node.expression !== undefined && node.expression !== null) {
          const value = this.norm(node.expression as Node, frame, out);
          if (stack.length === 1) out.returns.push(value);
        }
        this.walk(node.expression, frame, out, depth, stack);
        return;
      case "Identifier": case "MemberAccess": case "IndexAccess": {
        const at = this.norm(node, frame, out);
        if (at.access !== undefined) out.reads.push(at.access);
        if (node.nodeType !== "Identifier") this.walk(node.nodeType === "IndexAccess" ? [node.baseExpression, node.indexExpression] : node.expression, frame, out, depth, stack);
        return;
      }
      default:
        for (const child of Object.values(node)) this.walk(child, frame, out, depth, stack);
    }
  }

  private assembly(block: unknown, frame: Frame, out: Summary): void {
    const visit = (value: unknown): void => {
      if (Array.isArray(value)) return value.forEach(visit);
      if (typeof value !== "object" || value === null) return;
      const node = value as { nodeType?: string; functionName?: { name?: string } };
      if (node.nodeType === "YulFunctionCall") {
        const name = String(node.functionName?.name ?? "");
        const kind = ASSEMBLY_VIOLATIONS[name];
        if (kind !== undefined) out.violations.push({ kind, where: `${frame.fn} (assembly ${name})` });
      }
      Object.values(node).forEach(visit);
    };
    visit(block);
  }

  private call(node: Node, frame: Frame, out: Summary, depth: number, stack: number[]): void {
    const args = (node.arguments ?? []) as Node[];
    if (node.kind === "typeConversion" || node.kind === "structConstructorCall") {
      this.walk(args, frame, out, depth, stack);
      return;
    }
    let callee = node.expression as Node;
    if (callee.nodeType === "FunctionCallOptions") {
      const names = (callee.names ?? []) as string[];
      if (names.includes("value")) out.violations.push({ kind: "sends-value", where: frame.fn });
      this.walk(callee.options, frame, out, depth, stack);
      callee = callee.expression as Node;
    }
    if (callee.nodeType === "Identifier") {
      const id = callee.referencedDeclaration as number | undefined;
      const declared = this.node(id)?.nodeType;
      if (declared === "EventDefinition" || declared === "ErrorDefinition") {
        this.walk(args, frame, out, depth, stack);
        return;
      }
      if (id !== undefined && id >= BUILTIN_FROM) {
        if (callee.name === "selfdestruct" || callee.name === "suicide") out.violations.push({ kind: "selfdestruct", where: frame.fn });
        this.walk(args, frame, out, depth, stack);
        return;
      }
    }
    if (callee.nodeType === "MemberAccess") {
      const base = callee.expression as Node;
      const receiverType = typeOf(base);
      if (base.nodeType === "Identifier" && base.name === "abi") {
        this.walk(args, frame, out, depth, stack);
        return;
      }
      if (/^address( payable)?$/.test(receiverType) && Object.hasOwn(ADDRESS_MEMBERS, String(callee.memberName))) {
        out.violations.push({ kind: ADDRESS_MEMBERS[String(callee.memberName)] as Violation, where: frame.fn });
        this.walk([args, base], frame, out, depth, stack);
        return;
      }
      if (/^type\(/.test(receiverType) === false && /^contract /.test(receiverType)) {
        const decl = this.node(callee.referencedDeclaration);
        const scope = this.node(decl?.scope);
        if (decl?.nodeType === "FunctionDefinition" && scope?.contractKind !== "library") {
          const target = base.nodeType === "Identifier" && base.name === "this" ? undefined : this.addressOf(base);
          out.calls.push({ target, selector: String(decl.functionSelector ?? ""), mutability: String(decl.stateMutability), args: args.map((a) => this.norm(a, frame, out)) });
          this.walk([args, base], frame, out, depth, stack);
          return;
        }
      }
    }
    const target = this.targetOf(node, frame, out);
    if (target === undefined) {
      const member = callee.nodeType === "MemberAccess" && callee.referencedDeclaration === undefined;
      if (member && ["push", "pop"].includes(String(callee.memberName)) && /\[\]/.test(typeOf(callee.expression as Node))) {
        const at = this.norm(callee.expression as Node, frame, out);
        if (at.access !== undefined) out.writes.push({ access: at.access, value: `compound${String(callee.memberName)}`, inToken: frame.inToken });
        this.walk(args, frame, out, depth, stack);
        return;
      }
      if (member) {
        this.walk([args, callee.expression], frame, out, depth, stack);
        return;
      }
      out.unresolved.push(`call:${callee.nodeType === "MemberAccess" ? String(callee.memberName) : String(callee.name ?? callee.nodeType)}`);
      this.walk(args, frame, out, depth, stack);
      return;
    }
    if (target.kind === "external") {
      out.unresolved.push(`call:${String(callee.memberName)}`);
      return;
    }
    if (target.kind === "library" && target.fn.visibility !== "internal" && target.fn.visibility !== "private") {
      out.violations.push({ kind: "library-delegatecall", where: frame.fn });
      return;
    }
    const supplied = args.map((a) => this.norm(a, frame, out));
    this.walk(args, frame, out, depth, stack);
    this.internal(target.fn, target.receiver === undefined ? supplied : [target.receiver, ...supplied], frame, out, depth, stack);
  }

  private internal(fn: Node, args: Val[], frame: Frame, out: Summary, depth: number, stack: number[]): void {
    const name = String(fn.name);
    const key = fn.id;
    if (stack.includes(key)) return;
    if (depth >= MAX_DEPTH) {
      out.unresolved.push(`depth:${name}`);
      return;
    }
    const token = TOKEN_FUNCTIONS.has(name) && fn.implemented === true;
    if (token) out.tokenCalls.push({ fn: name, args });
    const env = new Map<number, Val>();
    (fn.parameters.parameters as Node[]).forEach((param, i) => env.set(param.id, this.bind(param, args[i] ?? { text: `l:${String(param.name)}` })));
    this.enter(fn, { env, inToken: frame.inToken || token, fn: name, scope: fn.scope as number }, out, depth, [...stack, key]);
  }
}
