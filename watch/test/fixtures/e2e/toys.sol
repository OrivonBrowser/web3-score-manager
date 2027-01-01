// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

// Small contracts the end-to-end test of the contract judging deploys on a local chain, each the shape one case needs.
// None uses a library: they compile with the compiler that came with the tool.

/// A contract that hands the caller's authority to any contract: its `execute` is the function a judge must leave out.
contract Forwarder {
    address public owner = msg.sender;
    string public note;

    function setNote(string calldata text) external {
        require(msg.sender == owner, "owner only");
        note = text;
    }

    function execute(address target, bytes calldata data) external returns (bytes memory result) {
        require(msg.sender == owner, "owner only");
        bool ok;
        (ok, result) = target.call(data);
        require(ok, "call failed");
    }
}

/// A counter whose source the test never serves, so its code has no verified source.
contract Counter {
    uint256 public count;

    function bump() external {
        count += 1;
    }
}

/// An ERC-1967 proxy: the implementation address sits in the standard slot and every call is delegated to it.
contract Erc1967Proxy {
    bytes32 private constant IMPLEMENTATION_SLOT = 0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc;

    constructor(address implementation) {
        assembly {
            sstore(IMPLEMENTATION_SLOT, implementation)
        }
    }

    fallback() external payable {
        assembly {
            let target := sload(IMPLEMENTATION_SLOT)
            calldatacopy(0, 0, calldatasize())
            let ok := delegatecall(gas(), target, 0, calldatasize(), 0, 0)
            returndatacopy(0, 0, returndatasize())
            switch ok
            case 0 { revert(0, returndatasize()) }
            default { return(0, returndatasize()) }
        }
    }
}

/// A registry that counts the accounts holding each role, as a proxy's implementation: what a lock reads (`roleCount(31)` is zero when
/// nobody can upgrade the proxy in front of it). `grant` is a toy with no guard.
contract Registry {
    mapping(uint256 => uint256) public roleCount;

    function grant(uint256 role) external {
        roleCount[role] += 1;
    }
}

/// A proxy logic, as a UUPS proxy factory deploys one: minimal proxies delegate to it, and it forwards every call to the address in the
/// ERC-1967 slot of the copy it runs for. It has no guard on `initialize`: a toy.
contract UupsProxyLogic {
    bytes32 private constant IMPLEMENTATION_SLOT = 0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc;

    function initialize(address implementation) external {
        assembly {
            sstore(IMPLEMENTATION_SLOT, implementation)
        }
    }

    fallback() external payable {
        assembly {
            let target := sload(IMPLEMENTATION_SLOT)
            calldatacopy(0, 0, calldatasize())
            let ok := delegatecall(gas(), target, 0, calldatasize(), 0, 0)
            returndatacopy(0, 0, returndatasize())
            switch ok
            case 0 { revert(0, returndatasize()) }
            default { return(0, returndatasize()) }
        }
    }
}

/// A beacon: the one place that says which implementation its proxies run.
contract Beacon {
    address public implementation;

    constructor(address first) {
        implementation = first;
    }
}

/// A beacon proxy: it asks its beacon, at every call, which code to run.
contract BeaconProxy {
    bytes32 private constant BEACON_SLOT = 0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50;

    constructor(address beacon) {
        assembly {
            sstore(BEACON_SLOT, beacon)
        }
    }

    fallback() external payable {
        address target = Beacon(address(uint160(uint256(_beacon())))).implementation();
        assembly {
            calldatacopy(0, 0, calldatasize())
            let ok := delegatecall(gas(), target, 0, calldatasize(), 0, 0)
            returndatacopy(0, 0, returndatasize())
            switch ok
            case 0 { revert(0, returndatasize()) }
            default { return(0, returndatasize()) }
        }
    }

    function _beacon() private view returns (bytes32 word) {
        assembly {
            word := sload(BEACON_SLOT)
        }
    }
}
