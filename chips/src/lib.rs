//! Ootlebook chips: free play chips (CHIP) for Ootlebook on mainnet, where stakes are chips and TARI pays only the
//! network fees. No admin and no owner: only this component can mint CHIP, and its settings are fixed when it is
//! created. A chip has no value: it can't be bought, and nothing pays one out.
//!
//! - **One claim per key.** A claim mints a receipt whose id is the signer's public key and burns it at once. A
//!   burnt receipt keeps its id, so a second claim by the same key fails.
//! - **At most `per_epoch` claims an epoch.** New keys are cheap, so this caps how fast chips are made.

use tari_template_lib::prelude::*;

#[template]
mod chips {
    use super::*;

    pub struct OotlebookChips {
        chips: ResourceAddress,
        receipts: ResourceAddress,
        amount: Amount,
        per_epoch: u64,
        epoch: u64,
        claims_in_epoch: u64,
    }

    impl OotlebookChips {
        /// Each claim mints `amount` of CHIP (6 decimals, as TARI), at most `per_epoch` times an epoch. Fixed forever.
        pub fn new(amount: Amount, per_epoch: u64) -> Component<Self> {
            assert!(amount.is_positive(), "the claim must be positive");
            assert!(per_epoch > 0, "allow at least one claim an epoch");
            let alloc = CallerContext::allocate_component_address(None);
            let this = rule!(component(alloc.get_address()));
            // Burning, recalling and freezing stay denied (the defaults), and with no owner nobody can change a rule.
            let chips = ResourceBuilder::public_fungible()
                .with_token_symbol("CHIP")
                .add_metadata("description", "Ootlebook play chips: free, and worth nothing")
                .with_divisibility(6)
                .mintable(this.clone(), UpdateRule::Locked)
                .with_owner_rule(OwnerRule::None)
                .build();
            let receipts = ResourceBuilder::non_fungible()
                .with_token_symbol("CHIPCLAIM")
                .mintable(this.clone(), UpdateRule::Locked)
                .burnable(this, UpdateRule::Locked)
                .withdrawable(rule!(deny_all), UpdateRule::Locked)
                .with_owner_rule(OwnerRule::None)
                .disable_total_supply_tracking()
                .build();
            Component::new(Self { chips, receipts, amount, per_epoch, epoch: 0, claims_in_epoch: 0 })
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
            let receipt = NonFungibleId::from_public_key(CallerContext::transaction_signer_public_key());
            ResourceManager::get(self.receipts).mint_non_fungible(receipt, &(), &()).burn();
            emit_event("claimed", metadata!("amount" => self.amount.to_string()));
            ResourceManager::get(self.chips).mint_fungible(self.amount)
        }
    }
}
