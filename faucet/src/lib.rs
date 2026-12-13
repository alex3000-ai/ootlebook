//! Ootlebook faucet: a little tTARI for anyone new, enough to register and play some Ootlebook rounds. No admin and
//! no owner: the settings are fixed when it is created, and anyone may top it up.
//!
//! - **From a zero balance.** `claim` returns the coins, so one transaction can claim, put them in the claimer's
//!   account (creating it) and pay its fee from them, all in the fee phase. A refused claim then costs nothing.
//! - **One claim per key.** A claim mints a receipt whose id is the signer's public key and burns it at once. A
//!   burnt receipt keeps its id, so a second claim by the same key fails.
//! - **At most `per_epoch` claims an epoch.** New keys are free, so this is what slows anyone draining it.

use tari_template_lib::prelude::*;

#[template]
mod faucet {
    use super::*;

    pub struct OotlebookFaucet {
        vault: Vault,
        receipts: ResourceAddress,
        amount: Amount,
        per_epoch: u64,
        epoch: u64,
        claims_in_epoch: u64,
    }

    impl OotlebookFaucet {
        /// Each claim pays `amount` of tTARI, at most `per_epoch` times an epoch. Fixed forever. Starts empty.
        pub fn new(amount: Amount, per_epoch: u64) -> Component<Self> {
            assert!(amount.is_positive(), "the claim must be positive");
            assert!(per_epoch > 0, "allow at least one claim an epoch");
            let alloc = CallerContext::allocate_component_address(None);
            let this = rule!(component(alloc.get_address()));
            let receipts = ResourceBuilder::non_fungible()
                .with_token_symbol("CLAIM")
                .mintable(this.clone(), UpdateRule::Locked)
                .burnable(this, UpdateRule::Locked)
                .recallable(rule!(deny_all), UpdateRule::Locked)
                .freezable(rule!(deny_all), UpdateRule::Locked)
                .withdrawable(rule!(deny_all), UpdateRule::Locked)
                .with_owner_rule(OwnerRule::None)
                .disable_total_supply_tracking()
                .build();
            Component::new(Self { vault: Vault::new_empty(TARI_TOKEN), receipts, amount, per_epoch, epoch: 0, claims_in_epoch: 0 })
                .with_address_allocation(alloc)
                .with_access_rules(AccessRules::new().default(rule!(allow_all)))
                .with_owner_rule(OwnerRule::None)
                .create()
        }

        /// The signer's one claim, to deposit in an account.
        pub fn claim(&mut self) -> Bucket {
            let epoch = Consensus::current_epoch();
            if epoch != self.epoch {
                self.epoch = epoch;
                self.claims_in_epoch = 0;
            }
            assert!(self.claims_in_epoch < self.per_epoch, "this epoch's claims are used up: try again next epoch");
            self.claims_in_epoch += 1;
            assert!(self.vault.balance() >= self.amount, "the faucet is empty");
            let receipt = NonFungibleId::from_public_key(CallerContext::transaction_signer_public_key());
            ResourceManager::get(self.receipts).mint_non_fungible(receipt, &(), &()).burn();
            emit_event("claimed", metadata!("amount" => self.amount.to_string()));
            self.vault.withdraw(self.amount)
        }

        /// Tops the faucet up. Anyone may.
        pub fn deposit(&self, bucket: Bucket) {
            emit_event("deposited", metadata!("amount" => bucket.amount().to_string()));
            self.vault.deposit(bucket);
        }
    }
}
