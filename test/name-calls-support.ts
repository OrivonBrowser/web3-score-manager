import solc from "solc";
import { ZERO_WORD, keccakHex } from "../src/name-call-chain.ts";
import type { ChainReader } from "../src/name-call-chain.ts";
import type { Deps } from "../src/name-call-evaluate.ts";
import { compileSource, compilerLoader } from "../src/name-call-source.ts";
import type { Compiled, VerifiedSource } from "../src/name-call-source.ts";

// A made-up name system, "Example", for the checks of a declaration: a registry of names with records, managers and primary names, a wrapper
// that turns a name into a token, a proxy, and a set of functions that are not what a shape says. Nothing here is a real contract.

/** Where the wrapper looks the names up: a literal in its source, so the code fixes it. */
export const SHELF = "0x0000000000000000000000000000000000001234";

export const SOURCE = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

interface IToken {
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

interface IShelf {
    function holderOf(bytes32 label) external view returns (address);
    function handOver(bytes32 label, address to) external;
}

abstract contract Guard {
    uint256 private _status = 1;
    modifier nonReentrant() {
        require(_status == 1, "busy");
        _status = 2;
        _;
        _status = 1;
    }
}

contract ExampleNames is Guard {
    IToken public feeToken;
    address public treasury;
    address public delegate;
    mapping(bytes32 => address) public holder;
    mapping(bytes32 => address) public manager;
    mapping(bytes32 => mapping(string => string)) public records;
    mapping(bytes32 => mapping(string => string)) public notes;
    mapping(address => bytes32) public primary;
    mapping(address => uint256) public credits;
    uint256 public total;

    constructor(IToken token, address to, address by) {
        feeToken = token;
        treasury = to;
        delegate = by;
    }

    function claim(bytes32 label) external nonReentrant {
        require(holder[label] == address(0), "taken");
        holder[label] = msg.sender;
    }

    function give(bytes32 label, address to) external {
        require(holder[label] == msg.sender, "not yours");
        holder[label] = to;
    }

    function setRecord(bytes32 label, string calldata key, string calldata value) external {
        require(holder[label] == msg.sender, "not yours");
        records[label][key] = value;
        total += 1;
    }

    function clearRecord(bytes32 label, string calldata key) external {
        require(holder[label] == msg.sender, "not yours");
        delete records[label][key];
    }

    function setManager(bytes32 label, address who) external {
        require(holder[label] == msg.sender, "not yours");
        manager[label] = who;
    }

    function clearManager(bytes32 label) external {
        require(holder[label] == msg.sender, "not yours");
        delete manager[label];
    }

    function setPrimary(bytes32 label) external {
        require(holder[label] == msg.sender, "not yours");
        primary[msg.sender] = label;
    }

    function clearPrimary() external {
        delete primary[msg.sender];
    }

    function removeManager(bytes32 label) external {
        setManagerInternal(label, address(0));
    }

    function setManagerInternal(bytes32 label, address who) internal {
        require(holder[label] == msg.sender, "not yours");
        manager[label] = who;
    }

    function recordOf(bytes32 label, string calldata key) external view returns (string memory) {
        return records[label][key];
    }

    function noteOf(bytes32 label, string calldata key) external view returns (string memory) {
        return notes[label][key];
    }

    function holderOf(bytes32 label) external view returns (address) {
        return holder[label];
    }

    function tipRecord(bytes32 label, string calldata key, string calldata value) external {
        feeToken.transferFrom(msg.sender, treasury, 1 ether);
        records[label][key] = value;
    }

    function payRecord(bytes32 label, string calldata key, string calldata value) external {
        (bool ok, ) = treasury.call{value: 1}("");
        require(ok, "failed");
        records[label][key] = value;
    }

    function spendRecord(bytes32 label, string calldata key, string calldata value) external {
        credits[msg.sender] -= 1;
        records[label][key] = value;
    }

    function swapRecord(bytes32 label, string calldata key, string calldata value) external {
        require(holder[label] == msg.sender, "not yours");
        records[label][key] = key;
    }

    function otherRecord(bytes32 label, string calldata key, string calldata value) external {
        require(holder[label] == msg.sender, "not yours");
        records[label][value] = value;
    }

    function hijackRecord(bytes32 label, string calldata key, string calldata value) external {
        holder[label] = msg.sender;
        records[label][key] = value;
    }

    function forwardRecord(bytes32 label, string calldata key, string calldata value) external {
        (bool ok, ) = delegate.delegatecall(msg.data);
        require(ok, "failed");
        records[label][key] = value;
    }

    function assemblyRecord(bytes32 label, string calldata key, string calldata value) external {
        assembly {
            pop(call(gas(), sload(0), 0, 0, 0, 0, 0))
        }
        records[label][key] = value;
    }

    function noteRecord(bytes32 label, string calldata key, string calldata value) external {
        require(holder[label] == msg.sender, "not yours");
        records[label][key] = value;
    }

    function payableRecord(bytes32 label, string calldata key, string calldata value) external payable {
        require(holder[label] == msg.sender, "not yours");
        records[label][key] = value;
    }

    function readRecord(bytes32 label, string calldata key, string calldata value) external view returns (bool) {
        return bytes(records[label][key]).length == bytes(value).length;
    }
}

contract ExampleShelf {
    mapping(bytes32 => address) public holderOf;

    function handOver(bytes32 label, address to) external {
        require(holderOf[label] == msg.sender, "not yours");
        holderOf[label] = to;
    }
}

abstract contract TinyToken {
    mapping(uint256 => address) internal _owners;
    mapping(address => uint256) internal _balances;

    function ownerOf(uint256 id) public view returns (address) {
        address holder = _owners[id];
        require(holder != address(0), "none");
        return holder;
    }

    function _mint(address to, uint256 id) internal {
        require(to != address(0), "zero");
        require(_owners[id] == address(0), "minted");
        _balances[to] += 1;
        _owners[id] = to;
    }

    function _burn(uint256 id) internal {
        address holder = ownerOf(id);
        _balances[holder] -= 1;
        delete _owners[id];
    }
}

contract ExampleWrapper is TinyToken {
    IShelf public shelf = IShelf(${SHELF});
    address public treasury;
    mapping(uint256 => bytes32) public idToName;
    mapping(bytes32 => uint256) public nameToId;
    mapping(bytes32 => address) public waiting;
    uint256 public next = 1;

    function prepare(bytes32 label) external {
        require(shelf.holderOf(label) == msg.sender, "not yours");
        waiting[label] = msg.sender;
    }

    function wrap(bytes32 label) external {
        require(shelf.holderOf(label) == address(this), "not handed over");
        require(waiting[label] == msg.sender, "not waiting");
        uint256 id = next;
        next += 1;
        _mint(msg.sender, id);
        idToName[id] = label;
        nameToId[label] = id;
        delete waiting[label];
    }

    function unwrap(uint256 id) external {
        require(ownerOf(id) == msg.sender, "not yours");
        bytes32 label = idToName[id];
        shelf.handOver(label, msg.sender);
        delete idToName[id];
        delete nameToId[label];
        _burn(id);
    }

    function unwrapElsewhere(uint256 id) external {
        require(ownerOf(id) == msg.sender, "not yours");
        bytes32 label = idToName[id];
        shelf.handOver(label, treasury);
        delete idToName[id];
        delete nameToId[label];
        _burn(id);
    }

    function wrapForOther(bytes32 label) external {
        require(shelf.holderOf(label) == address(this), "not handed over");
        require(waiting[label] == msg.sender, "not waiting");
        _mint(treasury, next);
        idToName[next] = label;
        nameToId[label] = next;
        next += 1;
    }
}

contract ExampleProxy {
    fallback() external payable {
        assembly {
            calldatacopy(0, 0, calldatasize())
            let target := sload(0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc)
            let result := delegatecall(gas(), target, 0, calldatasize(), 0, 0)
            returndatacopy(0, 0, returndatasize())
            switch result
            case 0 { revert(0, returndatasize()) }
            default { return(0, returndatasize()) }
        }
    }
}

contract ExampleProxyWithAdmin {
    function upgrade(address next) external {}

    fallback() external payable {}
}
`;

export const BUNDLED = solc.version().replace(/\.Emscripten.*$/, "");

export interface Built {
  contract: string;
  address: string;
  verified: VerifiedSource;
  compiled: Compiled;
  code: string;
}

const compiledOnce = new Map<string, Promise<Compiled>>();

/** A contract of `SOURCE` as the watch would find it: its verified source, recompiled, and the code a chain would hold for it. */
export async function build(contract: string, address: string): Promise<Built> {
  const verified: VerifiedSource = {
    match: "exact_match",
    compilerVersion: BUNDLED,
    fullyQualifiedName: `Example.sol:${contract}`,
    name: contract,
    stdJsonInput: { language: "Solidity", sources: { "Example.sol": { content: SOURCE } }, settings: { optimizer: { enabled: true, runs: 200 } } },
    url: `https://sourcify.example/server/v2/contract/1/${address}`,
  };
  if (!compiledOnce.has(contract)) compiledOnce.set(contract, compileSource(verified, compilerLoader()));
  const compiled = await (compiledOnce.get(contract) as Promise<Compiled>);
  return { contract, address, verified, compiled, code: compiled.runtime };
}

export const HASH = `0x${"ab".repeat(32)}`;

/** A word holding an address, as a storage slot returns it. */
export const wordOf = (address: string): string => `0x${"0".repeat(24)}${address.slice(2)}`;

export interface World {
  slots?: Record<string, string>;
  /** Code to answer in place of a contract's own, by address. */
  code?: Record<string, string>;
  /** Contracts whose source the service does not hold. */
  unverified?: string[];
  block?: number;
}

export function world(contracts: readonly Built[], options: World = {}): Deps {
  const chain: ChainReader = {
    pin: async () => ({ number: options.block ?? 1234, hash: HASH, nodes: 3 }),
    code: async (_chain, address) => options.code?.[address] ?? contracts.find((one) => one.address === address)?.code ?? "0x",
    storage: async (_chain, address, slot) => options.slots?.[`${address}:${slot}`] ?? ZERO_WORD,
  };
  return {
    chain,
    sourcify: async (_chain, address) => (options.unverified?.includes(address) === true ? undefined : contracts.find((one) => one.address === address)?.verified),
    compiler: compilerLoader(),
  };
}

export const codeHashOf = (built: Built): string => keccakHex(built.code);

const NAME = { role: "name", as: "label-bytes32" } as const;
const KEY = { role: "key" } as const;
const TEXT = { role: "value", as: "text" } as const;
const ACCOUNT = { role: "account" } as const;

/** The declarations the example registry gets right, each in the shape its code has. */
export const GOOD = {
  claim: { signature: "claim(bytes32)", shape: "claim-name", args: [NAME], now: { signature: "holderOf(bytes32)", args: ["name"], returns: "address" } },
  give: { signature: "give(bytes32,address)", shape: "give-name", args: [NAME, ACCOUNT], now: { signature: "holder(bytes32)", args: ["name"], returns: "address" } },
  setRecord: { signature: "setRecord(bytes32,string,string)", shape: "set-record", args: [NAME, KEY, TEXT], now: { signature: "recordOf(bytes32,string)", args: ["name", "key"], returns: "text" } },
  clearRecord: { signature: "clearRecord(bytes32,string)", shape: "clear-record", args: [NAME, KEY], now: { signature: "records(bytes32,string)", args: ["name", "key"], returns: "text" } },
  setManager: { signature: "setManager(bytes32,address)", shape: "set-manager", args: [NAME, ACCOUNT], now: { signature: "manager(bytes32)", args: ["name"], returns: "address" } },
  clearManager: { signature: "clearManager(bytes32)", shape: "clear-manager", args: [NAME], now: { signature: "manager(bytes32)", args: ["name"], returns: "address" } },
  removeManager: { signature: "removeManager(bytes32)", shape: "clear-manager", args: [NAME], now: { signature: "manager(bytes32)", args: ["name"], returns: "address" } },
  setPrimary: { signature: "setPrimary(bytes32)", shape: "set-primary", args: [NAME], now: { signature: "primary(address)", args: ["signer"], returns: "label-bytes32" } },
  clearPrimary: { signature: "clearPrimary()", shape: "clear-primary", args: [], now: { signature: "primary(address)", args: ["signer"], returns: "label-bytes32" } },
} as const;

export const WRAPPER = {
  prepare: { signature: "prepare(bytes32)", shape: "prepare-wrap", args: [NAME] },
  wrap: { signature: "wrap(bytes32)", shape: "wrap", args: [NAME] },
  unwrap: { signature: "unwrap(uint256)", shape: "unwrap", args: [{ role: "token" }], nameOf: { signature: "idToName(uint256)", args: ["token"], returns: "label-bytes32" } },
} as const;

export const SHELF_FUNCTIONS = [
  { signature: "handOver(bytes32,address)", shape: "give-name", args: [NAME, ACCOUNT], now: { signature: "holderOf(bytes32)", args: ["name"], returns: "address" } },
];

/** A declaration entry for a built contract. */
export function entryFor(built: Built, functions: readonly unknown[], extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { chainId: 1, address: built.address, codeHash: codeHashOf(built), namespace: ".example", functions, ...extra };
}
