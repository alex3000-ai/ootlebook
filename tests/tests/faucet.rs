//! Engine tests for the Ootlebook faucet, with fees charged as on the network.

use tari_crypto::ristretto::RistrettoSecretKey;
use tari_engine_types::{
    commit_result::TransactionResult,
    component::derive_component_address_from_public_key,
    virtual_substate::{VirtualSubstate, VirtualSubstateId},
};
use tari_ootle_transaction::{args, Transaction};
use tari_template_builtin::ACCOUNT_TEMPLATE_ADDRESS;
use tari_template_lib_types::{constants::TARI_TOKEN, crypto::RistrettoPublicKeyBytes, Amount, ComponentAddress};
use tari_template_test_tooling::{byte_type::ToByteType, TemplateTest};

const CLAIM: u64 = 1_200_000;
const PER_EPOCH: u64 = 2;
const MAX_FEE: u64 = 50_000;

struct Faucet {
    test: TemplateTest,
    faucet: ComponentAddress,
}

struct Claimer {
    key: RistrettoSecretKey,
    public: RistrettoPublicKeyBytes,
}

impl Claimer {
    fn account(&self) -> ComponentAddress {
        derive_component_address_from_public_key(&ACCOUNT_TEMPLATE_ADDRESS, &self.public)
    }
}

impl Faucet {
    /// A faucet holding `claims` claims' worth, put in by its creator.
    fn new(claims: u64) -> Self {
        let mut test = TemplateTest::new(env!("CARGO_MANIFEST_DIR"), ["../faucet"]);
        let (account, proof, key) = test.create_funded_account();
        let template = test.get_template_address("OotlebookFaucet");
        test.execute_expect_success(test.transaction().call_function(template, "new", args![Amount::from(CLAIM), PER_EPOCH]).finish().seal(&key), vec![proof]);
        let faucet = *test.return_values()[0].component_addresses().first().expect("component");
        let mut f = Self { test, faucet };
        if claims > 0 {
            f.deposit(account, &key, CLAIM * claims);
        }
        f.test.enable_fees();
        f
    }

    /// A key with no account yet.
    fn newcomer(&mut self) -> Claimer {
        let (_, public, key) = self.test.create_owner_proof();
        Claimer { key, public: public.to_byte_type() }
    }

    fn set_epoch(&mut self, epoch: u64) {
        self.test.set_virtual_substate(VirtualSubstateId::CurrentEpoch, VirtualSubstate::CurrentEpoch(epoch));
    }

    /// The claim as the client sends it: claim, put it in the claimer's account (creating it), pay the fee from it,
    /// all in the fee phase.
    fn claim_tx(&self, key: &RistrettoSecretKey, public: RistrettoPublicKeyBytes) -> Transaction {
        self.test
            .transaction()
            .with_fee_instructions_builder(|b| {
                b.call_method(self.faucet, "claim", args![])
                    .put_last_instruction_output_on_workspace("claim")
                    .create_account_with_bucket(public, "claim")
                    .put_last_instruction_output_on_workspace("account")
                    .pay_fee_from_component("account", MAX_FEE)
            })
            .finish()
            .seal(key)
    }

    /// Claims for `n`; returns the fee it paid.
    fn claim(&mut self, n: &Claimer) -> u64 {
        let tx = self.claim_tx(&n.key, n.public);
        let result = self.test.execute_expect_success(tx, vec![]);
        result.finalize.fee_receipt.total_fees_paid()
    }

    /// Asserts the claim is refused for `expected` and rejected whole, so the claimer pays nothing.
    fn refused(&mut self, key: &RistrettoSecretKey, public: RistrettoPublicKeyBytes, expected: &str) {
        let tx = self.claim_tx(key, public);
        let result = self.test.try_execute(tx, vec![]).unwrap();
        let TransactionResult::Reject(reason) = &result.finalize.result else {
            panic!("expected the claim to be rejected whole, got {:?}", result.finalize.result);
        };
        assert!(reason.to_string().contains(expected), "expected a rejection containing {expected:?}, got: {reason}");
    }

    /// `amount` from `account` into the faucet, signed by `key` (fees off, as funding isn't what's tested).
    fn deposit(&mut self, account: ComponentAddress, key: &RistrettoSecretKey, amount: u64) {
        let tx = self.test
            .transaction()
            .call_method(account, "withdraw", args![TARI_TOKEN, amount])
            .put_last_instruction_output_on_workspace("coins")
            .call_method(self.faucet, "deposit", args![Workspace("coins")])
            .finish()
            .seal(key);
        self.test.disable_fees();
        self.test.execute_expect_success(tx, vec![]);
        self.test.enable_fees();
    }

    fn balance(&mut self, account: ComponentAddress) -> u128 {
        self.test.disable_fees();
        let balance: Amount = self.test.call_method(account, "balance", args![TARI_TOKEN], vec![]);
        self.test.enable_fees();
        balance.to_u128()
    }
}

#[test]
fn a_newcomer_with_no_account_claims_and_the_claim_pays_the_fee() {
    let mut f = Faucet::new(3);
    let n = f.newcomer();
    let fee = f.claim(&n);
    assert!(fee > 0, "the network charges for a claim");
    assert_eq!(f.balance(n.account()), u128::from(CLAIM - fee));
}

#[test]
fn a_key_claims_once() {
    let mut f = Faucet::new(3);
    let n = f.newcomer();
    f.claim(&n);
    f.set_epoch(5);
    f.refused(&n.key, n.public, "Duplicate");
}

#[test]
fn an_empty_faucet_refuses_until_anyone_tops_it_up() {
    let mut f = Faucet::new(0);
    let n = f.newcomer();
    f.refused(&n.key, n.public, "the faucet is empty");

    let (stranger, _, key) = f.test.create_funded_account();
    f.deposit(stranger, &key, CLAIM);
    f.claim(&n);
}

#[test]
fn at_most_per_epoch_claims_an_epoch() {
    let mut f = Faucet::new(5);
    f.set_epoch(10);
    let (a, b, c) = (f.newcomer(), f.newcomer(), f.newcomer());
    f.claim(&a);
    f.claim(&b);
    f.refused(&c.key, c.public, "used up");
    f.set_epoch(11);
    f.claim(&c);
}

#[test]
fn an_account_that_already_exists_claims_the_same_way() {
    let mut f = Faucet::new(1);
    let (account, _, key, public) = f.test.create_funded_account_with_keypair();
    let before = f.balance(account);
    let fee = f.claim(&Claimer { key, public: public.to_byte_type() });
    assert_eq!(f.balance(account), before + u128::from(CLAIM - fee));
}
