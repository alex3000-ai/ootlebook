//! End-to-end tests for Ootlebook's rounds, executed in-process by the Ootle engine (`tari_template_test_tooling`).

use blake2::{digest::consts::U32, Blake2b, Digest};
use ootlebook::*;
use tari_crypto::ristretto::RistrettoSecretKey;
use tari_engine_types::{
    indexed_value::IndexedValue,
    virtual_substate::{VirtualSubstate, VirtualSubstateId},
};
use tari_ootle_transaction::{args, builder::named_args::NamedArg, Transaction};
use tari_template_lib_types::{constants::TARI_TOKEN, Amount, ComponentAddress, Hash32, NonFungibleAddress};
use tari_template_test_tooling::TemplateTest;

const STAKE: u64 = 1_000;
const PERIOD: u64 = 2;

/// Computed by the JS client's test (client/test.mjs) for the same inputs, so both sides seal alike.
const SEAL_VECTOR: &str = "aea5a770ddafd06cad25a8d174f1746d09103a97e71cbb7a7f832f9b9dcdc7ff";

fn seal(hub: &ComponentAddress, round: u64, name: &str, guess: u8, salt: &Hash32) -> Hash32 {
    Hash32::from_array(Blake2b::<U32>::digest(seal_preimage(hub, round, name, guess, salt)).into())
}

struct Party {
    account: ComponentAddress,
    proof: NonFungibleAddress,
    key: RistrettoSecretKey,
}

struct Game {
    test: TemplateTest,
    hub: ComponentAddress,
}

impl Game {
    fn deploy() -> (Self, Party) {
        let mut test = TemplateTest::new(env!("CARGO_MANIFEST_DIR"), ["../template"]);
        let (account, proof, key) = test.create_funded_account();
        let template = test.get_template_address("Ootlebook");
        test.execute_expect_success(test.transaction().call_function(template, "new", args![TARI_TOKEN, Amount::from(STAKE), PERIOD]).finish().seal(&key), vec![proof.clone()]);
        let hub = *test.return_values()[0].component_addresses().first().expect("component");
        (Self { test, hub }, Party { account, proof, key })
    }

    /// A funded account registered as `name`.
    fn player(&mut self, name: &str) -> Party {
        let (account, proof, key) = self.test.create_funded_account();
        let p = Party { account, proof, key };
        let tx = self.payout(&p, "register", args![name]);
        self.ok(tx, &p);
        p
    }

    fn set_epoch(&mut self, epoch: u64) {
        self.test.set_virtual_substate(VirtualSubstateId::CurrentEpoch, VirtualSubstate::CurrentEpoch(epoch));
    }

    /// `method`, whose returned bucket goes into `p`'s account.
    fn payout(&self, p: &Party, method: &str, args: Vec<NamedArg>) -> Transaction {
        self.test.transaction()
            .call_method(self.hub, method, args)
            .put_last_instruction_output_on_workspace("out")
            .call_method(p.account, "deposit", args![Workspace("out")])
            .finish()
            .seal(&p.key)
    }

    fn join_tx(&self, p: &Party, round: u64, name: &str, seal: Hash32, stake: u64) -> Transaction {
        self.test.transaction()
            .call_method(p.account, "withdraw", args![TARI_TOKEN, stake])
            .put_last_instruction_output_on_workspace("stake")
            .call_method(self.hub, "join", args![round, name, seal, Workspace("stake")])
            .finish()
            .seal(&p.key)
    }

    fn plain(&self, p: &Party, method: &str, args: Vec<NamedArg>) -> Transaction {
        self.test.transaction().call_method(self.hub, method, args).finish().seal(&p.key)
    }

    fn ok(&mut self, tx: Transaction, p: &Party) {
        self.test.execute_expect_success(tx, vec![p.proof.clone()]);
    }

    fn fails(&mut self, tx: Transaction, p: &Party, expected: &str) {
        let reason = self.test.execute_expect_failure(tx, vec![p.proof.clone()]).to_string();
        assert!(reason.contains(expected), "expected rejection containing {expected:?}, got: {reason}");
    }

    /// Seals `guess` for `name` in the round taking guesses at the current epoch; returns the salt.
    fn join(&mut self, p: &Party, name: &str, round: u64, guess: u8) -> Hash32 {
        let salt = Hash32::from_array(rand::random());
        let tx = self.join_tx(p, round, name, seal(&self.hub, round, name, guess, &salt), STAKE);
        self.ok(tx, p);
        salt
    }

    fn reveal(&mut self, p: &Party, name: &str, round: u64, guess: u8, salt: Hash32) {
        let tx = self.plain(p, "reveal", args![round, name, guess, salt]);
        self.ok(tx, p);
    }

    fn read(&mut self, p: &Party, method: &str, args: Vec<NamedArg>) -> IndexedValue {
        let tx = self.plain(p, method, args);
        self.ok(tx, p);
        self.test.return_values()[0].clone()
    }

    fn round(&mut self, p: &Party, round: u64) -> Round {
        self.read(p, "get_round", args![round]).decoded::<(RoundInfo, Round)>().expect("a round").1
    }

    /// (last round, pot, jackpot)
    fn status(&mut self, p: &Party) -> (Option<u64>, u128, u128) {
        let (last, pot, jackpot): (Option<u64>, Amount, Amount) = self.read(p, "status", args![]).decoded().expect("status");
        (last, pot.to_u128(), jackpot.to_u128())
    }
}

#[test]
fn closest_to_two_thirds_of_the_average_wins_the_pot() {
    let (mut g, reader) = Game::deploy();
    let alice = g.player("alice");
    let bob = g.player("bob");
    let carol = g.player("carol");
    g.set_epoch(100); // round 50 takes guesses during epochs 100 and 101
    let a = g.join(&alice, "alice", 50, 30);
    let b = g.join(&bob, "bob", 50, 60);
    let c = g.join(&carol, "carol", 50, 90);
    g.set_epoch(102); // reveals
    g.reveal(&alice, "alice", 50, 30, a);
    g.reveal(&bob, "bob", 50, 60, b);
    g.reveal(&carol, "carol", 50, 90, c);
    let settle = g.plain(&reader, "settle", args![50u64]);
    g.fails(settle, &reader, "still running");
    g.set_epoch(104);
    let settle = g.plain(&reader, "settle", args![50u64]);
    g.ok(settle, &reader);

    // Average 60, two-thirds 40: alice's 30 is closest.
    let round = g.round(&reader, 50);
    assert_eq!(round.prize, Some(Amount::from(3 * STAKE)));
    assert_eq!(round.entries.iter().map(|e| e.won).collect::<Vec<_>>(), [true, false, false]);
    assert_eq!(g.status(&reader), (Some(50), u128::from(3 * STAKE), 0));

    let claim = g.payout(&bob, "claim", args![50u64, "bob"]);
    g.fails(claim, &bob, "not a winner");
    let claim = g.payout(&bob, "claim", args![50u64, "alice"]);
    g.fails(claim, &bob, "only the key that registered");
    let claim = g.payout(&alice, "claim", args![50u64, "alice"]);
    g.ok(claim, &alice);
    let claim = g.payout(&alice, "claim", args![50u64, "alice"]);
    g.fails(claim, &alice, "already claimed");
    assert_eq!(g.status(&reader), (Some(50), 0, 0));
    let settle = g.plain(&reader, "settle", args![50u64]);
    g.fails(settle, &reader, "already settled");
}

#[test]
fn only_a_names_key_plays_and_each_name_once_a_round() {
    let (mut g, _) = Game::deploy();
    let alice = g.player("alice");
    let tx = g.payout(&alice, "register", args!["alice"]);
    g.fails(tx, &alice, "");
    let tx = g.payout(&alice, "register", args!["Alice!"]);
    g.fails(tx, &alice, "invalid name");
    let eve = g.player("eve");
    g.set_epoch(10);
    let tx = g.join_tx(&eve, 5, "alice", Hash32::zero(), STAKE);
    g.fails(tx, &eve, "only the key that registered");
    let tx = g.join_tx(&alice, 5, "alice", Hash32::zero(), STAKE - 1);
    g.fails(tx, &alice, "the stake must be exact");
    let tx = g.join_tx(&alice, 4, "alice", Hash32::zero(), STAKE);
    g.fails(tx, &alice, "round 4 is not taking guesses");
    let tx = g.join_tx(&alice, 6, "alice", Hash32::zero(), STAKE);
    g.fails(tx, &alice, "round 6 is not taking guesses");
    g.join(&alice, "alice", 5, 1);
    let tx = g.join_tx(&alice, 5, "alice", Hash32::zero(), STAKE);
    g.fails(tx, &alice, "already in this round");
}

#[test]
fn reveals_must_match_the_seal_and_come_in_the_reveal_phase() {
    let (mut g, _) = Game::deploy();
    let alice = g.player("alice");
    let bob = g.player("bob");
    g.set_epoch(20);
    let salt = g.join(&alice, "alice", 10, 42);
    // Bob copies alice's seal: the name inside it means he can never open it.
    let copied = seal(&g.hub, 10, "alice", 42, &salt);
    let tx = g.join_tx(&bob, 10, "bob", copied, STAKE);
    g.ok(tx, &bob);

    let early = g.plain(&alice, "reveal", args![10u64, "alice", 42u8, salt]);
    g.fails(early, &alice, "not taking reveals");
    g.set_epoch(22);
    let tx = g.plain(&alice, "reveal", args![10u64, "alice", 41u8, salt]);
    g.fails(tx, &alice, "does not match the seal");
    let tx = g.plain(&bob, "reveal", args![10u64, "bob", 42u8, salt]);
    g.fails(tx, &bob, "does not match the seal");
    let tx = g.plain(&alice, "reveal", args![10u64, "alice", 101u8, salt]);
    g.fails(tx, &alice, "0 to 100");
    g.reveal(&alice, "alice", 10, 42, salt);
    let tx = g.plain(&alice, "reveal", args![10u64, "alice", 42u8, salt]);
    g.fails(tx, &alice, "already revealed");
    g.set_epoch(24);
    let late = g.plain(&bob, "reveal", args![10u64, "bob", 42u8, salt]);
    g.fails(late, &bob, "not taking reveals");

    // Bob's unrevealed stake stays in the pot: alice, the only one revealed, takes both.
    let tx = g.plain(&bob, "settle", args![10u64]);
    g.ok(tx, &bob);
    assert_eq!(g.round(&bob, 10).prize, Some(Amount::from(2 * STAKE)));
}

#[test]
fn unclaimed_pots_and_odd_splits_roll_into_the_jackpot() {
    let (mut g, reader) = Game::deploy();
    let alice = g.player("alice");
    let bob = g.player("bob");
    let carol = g.player("carol");

    // Round 1: nobody reveals, so both stakes go to the jackpot.
    g.set_epoch(2);
    g.join(&alice, "alice", 1, 10);
    g.join(&bob, "bob", 1, 20);
    // Round 3, which names round 1 as the one before: a three-way tie.
    g.set_epoch(6);
    let a = g.join(&alice, "alice", 3, 50);
    let b = g.join(&bob, "bob", 3, 50);
    let c = g.join(&carol, "carol", 3, 50);
    assert_eq!(g.round(&reader, 3).entries.len(), 3);
    g.set_epoch(8);
    g.reveal(&alice, "alice", 3, 50, a);
    g.reveal(&bob, "bob", 3, 50, b);
    g.reveal(&carol, "carol", 3, 50, c);
    let settle = g.plain(&reader, "settle", args![1u64]);
    g.ok(settle, &reader);
    assert_eq!(g.round(&reader, 1).prize, Some(Amount::zero()));
    assert_eq!(g.status(&reader), (Some(3), u128::from(5 * STAKE), u128::from(2 * STAKE)));

    g.set_epoch(10);
    let settle = g.plain(&reader, "settle", args![3u64]);
    g.ok(settle, &reader);
    // 5,000 among three: 1,666 each, 2 left in the jackpot.
    let prize = 5 * STAKE / 3;
    assert_eq!(g.round(&reader, 3).prize, Some(Amount::from(prize)));
    assert_eq!(g.status(&reader), (Some(3), u128::from(5 * STAKE), 2));
    for (p, name) in [(&alice, "alice"), (&bob, "bob"), (&carol, "carol")] {
        let claim = g.payout(p, "claim", args![3u64, name]);
        g.ok(claim, p);
    }
    assert_eq!(g.status(&reader), (Some(3), 2, 2));
}

#[test]
fn rounds_link_back_to_the_one_played_before() {
    let (mut g, reader) = Game::deploy();
    let alice = g.player("alice");
    g.set_epoch(4);
    g.join(&alice, "alice", 2, 1);
    g.set_epoch(14);
    g.join(&alice, "alice", 7, 1);
    let info = |g: &mut Game, round: u64| g.read(&reader, "get_round", args![round]).decoded::<(RoundInfo, Round)>().expect("a round").0;
    assert_eq!(info(&mut g, 7).previous, Some(2));
    assert_eq!(info(&mut g, 2).previous, None);
    assert_eq!(g.status(&reader).0, Some(7));
}

#[test]
fn seals_match_the_js_client() {
    let hub: ComponentAddress = "component_0000000000000000000000000000000000000000000000000000000000000001".parse().expect("address");
    let salt = Hash32::from_array([7; 32]);
    assert_eq!(seal(&hub, 42, "alice", 33, &salt).to_string(), SEAL_VECTOR);
}
