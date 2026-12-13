//! Engine tests for Ootlebook's chip faucet: one claim per key, at most `per_epoch` claims an epoch, and only the
//! faucet mints CHIP.

use tari_crypto::ristretto::RistrettoSecretKey;
use tari_engine_types::virtual_substate::{VirtualSubstate, VirtualSubstateId};
use tari_ootle_transaction::{args, Transaction};
use tari_template_lib_types::{Amount, ComponentAddress, ResourceAddress};
use tari_template_test_tooling::TemplateTest;

const CLAIM: u64 = 1_000_000_000;
const PER_EPOCH: u64 = 2;

struct Chips {
    test: TemplateTest,
    faucet: ComponentAddress,
    chip: ResourceAddress,
}

struct Player {
    account: ComponentAddress,
    key: RistrettoSecretKey,
}

impl Chips {
    fn new() -> Self {
        let mut test = TemplateTest::new(env!("CARGO_MANIFEST_DIR"), ["../chips", "thief"]);
        let (_, proof, key) = test.create_funded_account();
        let template = test.get_template_address("OotlebookChips");
        test.execute_expect_success(test.transaction().call_function(template, "new", args![Amount::from(CLAIM), PER_EPOCH]).finish().seal(&key), vec![proof]);
        let faucet = *test.return_values()[0].component_addresses().first().expect("component");
        // State is an array in field order: CHIP is the first field.
        let chip = test.extract_component_value(faucet, "0");
        Self { test, faucet, chip }
    }

    fn player(&mut self) -> Player {
        let (account, _, key) = self.test.create_empty_account();
        Player { account, key }
    }

    fn set_epoch(&mut self, epoch: u64) {
        self.test.set_virtual_substate(VirtualSubstateId::CurrentEpoch, VirtualSubstate::CurrentEpoch(epoch));
    }

    fn claim_tx(&self, p: &Player) -> Transaction {
        self.test
            .transaction()
            .call_method(self.faucet, "claim", args![])
            .put_last_instruction_output_on_workspace("chips")
            .call_method(p.account, "deposit", args![Workspace("chips")])
            .finish()
            .seal(&p.key)
    }

    fn claim(&mut self, p: &Player) {
        self.test.execute_expect_success(self.claim_tx(p), vec![]);
    }

    fn refused(&mut self, p: &Player, expected: &str) {
        let reason = self.test.execute_expect_failure(self.claim_tx(p), vec![]).to_string();
        assert!(reason.contains(expected), "expected a refusal containing {expected:?}, got: {reason}");
    }

    fn chips_of(&mut self, account: ComponentAddress) -> Amount {
        self.test.call_method(account, "balance", args![self.chip], vec![])
    }
}

#[test]
fn a_claim_puts_chips_in_the_claimers_account() {
    let mut c = Chips::new();
    let p = c.player();
    c.claim(&p);
    assert_eq!(c.chips_of(p.account), Amount::from(CLAIM));
}

#[test]
fn a_key_claims_once() {
    let mut c = Chips::new();
    let p = c.player();
    c.claim(&p);
    c.set_epoch(5);
    c.refused(&p, "Duplicate");
}

#[test]
fn at_most_per_epoch_claims_an_epoch() {
    let mut c = Chips::new();
    c.set_epoch(10);
    let (a, b, d) = (c.player(), c.player(), c.player());
    c.claim(&a);
    c.claim(&b);
    c.refused(&d, "used up");
    c.set_epoch(11);
    c.claim(&d);
}

#[test]
fn nobody_else_mints_chips() {
    let mut c = Chips::new();
    let p = c.player();
    let thief = c.test.get_template_address("Thief");
    let tx = c
        .test
        .transaction()
        .call_function(thief, "mint", args![c.chip, Amount::from(CLAIM)])
        .put_last_instruction_output_on_workspace("chips")
        .call_method(p.account, "deposit", args![Workspace("chips")])
        .finish()
        .seal(&p.key);
    let reason = c.test.execute_expect_failure(tx, vec![]).to_string();
    assert!(reason.contains("Access Denied"), "expected the mint to be denied, got: {reason}");
    assert_eq!(c.chips_of(p.account), Amount::zero());
}
