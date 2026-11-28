// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// Holds the ETH a staking program pays out as rewards. The owner pays rewards, capped per payment.
contract RewardsVault {
    error NotOwner();
    error AboveMaxPayout();

    event Funded(address indexed from, uint256 amount);
    event Paid(address indexed to, uint256 amount);

    uint256 public immutable MAX_PAYOUT;
    address public owner;
    uint256 public totalFunded;
    uint256 public totalPaid;

    constructor(uint256 maxPayout) {
        MAX_PAYOUT = maxPayout;
    }

    /// Seeded bug for the demo: nothing stops a second call, so anyone can make themselves the owner.
    function initialize(address owner_) external {
        owner = owner_;
    }

    function fund() external payable {
        totalFunded += msg.value;
        emit Funded(msg.sender, msg.value);
    }

    function pay(address to, uint256 amount) external {
        if (msg.sender != owner) revert NotOwner();
        if (amount > MAX_PAYOUT) revert AboveMaxPayout();
        totalPaid += amount;
        emit Paid(to, amount);
        payable(to).transfer(amount);
    }

    function reserves() external view returns (uint256) {
        return address(this).balance;
    }

    function unpaid() external view returns (uint256) {
        return totalFunded - totalPaid;
    }
}
