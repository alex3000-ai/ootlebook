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

    /// (last round, pot, jackpot, forfeited)
    fn status(&mut self, p: &Party) -> (Option<u64>, u128, u128, u128) {
        let (last, pot, jackpot, forfeited): (Option<u64>, Amount, Amount, Amount) = self.read(p, "status", args![]).decoded().expect("status");
        (last, pot.to_u128(), jackpot.to_u128(), forfeited.to_u128())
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
    assert_eq!(g.status(&reader), (Some(50), u128::from(3 * STAKE), 0, 0));

    let claim = g.payout(&bob, "claim", args![50u64, "bob"]);
    g.fails(claim, &bob, "not a winner");
    let claim = g.payout(&bob, "claim", args![50u64, "alice"]);
    g.fails(claim, &bob, "only the key that registered");
    let claim = g.payout(&alice, "claim", args![50u64, "alice"]);
    g.ok(claim, &alice);
    let claim = g.payout(&alice, "claim", args![50u64, "alice"]);
    g.fails(claim, &alice, "already claimed");
    assert_eq!(g.status(&reader), (Some(50), 0, 0, 0));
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

    // Bob's unrevealed stake is forfeited, so keeping a guess back gains nothing: alice takes back only her own.
    let tx = g.plain(&bob, "settle", args![10u64]);
    g.ok(tx, &bob);
    assert_eq!(g.round(&bob, 10).prize, Some(Amount::from(STAKE)));
    assert_eq!(g.status(&bob), (Some(10), u128::from(2 * STAKE), 0, u128::from(STAKE)));
}

#[test]
fn sealed_guesses_are_forfeited_and_odd_splits_roll_into_the_jackpot() {
    let (mut g, reader) = Game::deploy();
    let names = ["alice", "bob", "carol", "dave"];
    let p: Vec<Party> = names.iter().map(|n| g.player(n)).collect();

    // Round 1: nobody reveals, so both stakes are forfeited and nobody wins.
    g.set_epoch(2);
    g.join(&p[0], "alice", 1, 10);
    g.join(&p[1], "bob", 1, 20);
    // Round 3, which names round 1 as the one before: three guess 20 and dave 100. Two-thirds of the average is 26.67,
    // so the three 20s share the four stakes.
    g.set_epoch(6);
    let guesses = [20u8, 20, 20, 100];
    let salts: Vec<Hash32> = (0..4).map(|i| g.join(&p[i], names[i], 3, guesses[i])).collect();
    g.set_epoch(8);
    for i in 0..4 {
        g.reveal(&p[i], names[i], 3, guesses[i], salts[i]);
    }
    let settle = g.plain(&reader, "settle", args![1u64]);
    g.ok(settle, &reader);
    assert_eq!(g.round(&reader, 1).prize, Some(Amount::zero()));
    assert_eq!(g.status(&reader), (Some(3), u128::from(6 * STAKE), 0, u128::from(2 * STAKE)));

    g.set_epoch(10);
    let settle = g.plain(&reader, "settle", args![3u64]);
    g.ok(settle, &reader);
    // 4,000 among three: 1,333 each, 1 left in the jackpot.
    let round = g.round(&reader, 3);
    assert_eq!(round.prize, Some(Amount::from(4 * STAKE / 3)));
    assert_eq!(round.entries.iter().map(|e| e.won).collect::<Vec<_>>(), [true, true, true, false]);
    assert_eq!(g.status(&reader), (Some(3), u128::from(6 * STAKE), 1, u128::from(2 * STAKE)));
    for i in 0..3 {
        let claim = g.payout(&p[i], "claim", args![3u64, names[i]]);
        g.ok(claim, &p[i]);
    }

    // Round 5: alice alone wins her stake back and the jackpot with it.
    let salt = g.join(&p[0], "alice", 5, 0);
    g.set_epoch(12);
    g.reveal(&p[0], "alice", 5, 0, salt);
    g.set_epoch(14);
    let settle = g.plain(&reader, "settle", args![5u64]);
    g.ok(settle, &reader);
    assert_eq!(g.round(&reader, 5).prize, Some(Amount::from(STAKE + 1)));
    let claim = g.payout(&p[0], "claim", args![5u64, "alice"]);
    g.ok(claim, &p[0]);
    assert_eq!(g.status(&reader), (Some(5), u128::from(2 * STAKE), 0, u128::from(2 * STAKE)));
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

/// One player's entry as the test expects it.
#[derive(Clone)]
struct Played {
    player: usize,
    guess: u8,
    salt: Hash32,
    revealed: bool,
    won: bool,
    claimed: bool,
}

#[test]
fn any_order_of_calls_keeps_the_pot_exact() {
    let (mut g, reader) = Game::deploy();
    let names = ["alice", "bob", "carol", "dave"];
    let players: Vec<Party> = names.iter().map(|n| g.player(n)).collect();
    let mut epoch = 40;
    g.set_epoch(epoch);
    let mut rounds: std::collections::BTreeMap<u64, (Vec<Played>, Option<u128>)> = Default::default();
    let (mut jackpot, mut forfeited) = (0u128, 0u128);
    // A fixed run of pseudo-random steps, so a failure repeats.
    let mut seed = 0x9e37_79b9_7f4a_7c15_u64;
    let mut next = |below: u64| {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        seed % below
    };
    let (mut passed, mut refused) = (0, 0);
    for _ in 0..160 {
        let phase = epoch / PERIOD;
        let known: Vec<u64> = rounds.keys().copied().collect();
        let pick_round = |r: u64| if known.is_empty() { phase } else { known[(r as usize) % known.len()] };
        match next(14) {
            0..=3 => {
                let p = next(names.len() as u64) as usize;
                let guess = next(101) as u8;
                let salt = Hash32::from_array(rand::random());
                let entries = rounds.get(&phase).map(|r| r.0.clone()).unwrap_or_default();
                let tx = g.join_tx(&players[p], phase, names[p], seal(&g.hub, phase, names[p], guess, &salt), STAKE);
                if entries.iter().all(|e| e.player != p) {
                    g.ok(tx, &players[p]);
                    rounds.entry(phase).or_default().0.push(Played { player: p, guess, salt, revealed: false, won: false, claimed: false });
                    passed += 1;
                } else {
                    g.test.execute_expect_failure(tx, vec![players[p].proof.clone()]);
                    refused += 1;
                }
            },
            4..=6 => {
                let r = pick_round(next(1_000));
                let Some((entries, _)) = rounds.get(&r).cloned() else { continue };
                let i = next(entries.len() as u64) as usize;
                let e = &entries[i];
                // One reveal in four tries the wrong number.
                let guess = if next(4) == 0 { (e.guess + 1) % 101 } else { e.guess };
                let tx = g.plain(&players[e.player], "reveal", args![r, names[e.player], guess, e.salt]);
                if phase == r + 1 && !e.revealed && guess == e.guess {
                    g.ok(tx, &players[e.player]);
                    rounds.get_mut(&r).unwrap().0[i].revealed = true;
                    passed += 1;
                } else {
                    g.test.execute_expect_failure(tx, vec![players[e.player].proof.clone()]);
                    refused += 1;
                }
            },
            7..=8 => {
                let r = pick_round(next(1_000));
                let Some((entries, prize)) = rounds.get(&r).cloned() else { continue };
                let tx = g.plain(&reader, "settle", args![r]);
                if phase >= r + 2 && prize.is_none() {
                    g.ok(tx, &reader);
                    let shown: Vec<u64> = entries.iter().filter(|e| e.revealed).map(|e| u64::from(e.guess)).collect();
                    let (n, sum) = (shown.len() as u64, shown.iter().sum::<u64>());
                    forfeited += u128::from(STAKE) * (entries.len() as u128 - u128::from(n));
                    let best = shown.iter().map(|&g| (3 * n * g).abs_diff(2 * sum)).min();
                    let round = rounds.get_mut(&r).unwrap();
                    round.1 = Some(match best {
                        None => 0,
                        Some(best) => {
                            let mut winners = 0u128;
                            for e in round.0.iter_mut().filter(|e| e.revealed && (3 * n * u64::from(e.guess)).abs_diff(2 * sum) == best) {
                                e.won = true;
                                winners += 1;
                            }
                            let total = u128::from(STAKE) * u128::from(n) + jackpot;
                            jackpot = total % winners;
                            total / winners
                        },
                    });
                    assert_eq!(g.round(&reader, r).prize, Some(Amount::new(round.1.unwrap())), "round {r}'s prize");
                    passed += 1;
                } else {
                    g.test.execute_expect_failure(tx, vec![reader.proof.clone()]);
                    refused += 1;
                }
            },
            9..=10 => {
                let r = pick_round(next(1_000));
                let Some((entries, prize)) = rounds.get(&r).cloned() else { continue };
                let i = next(entries.len() as u64) as usize;
                let e = &entries[i];
                let tx = g.payout(&players[e.player], "claim", args![r, names[e.player]]);
                if prize.is_some() && e.won && !e.claimed {
                    g.ok(tx, &players[e.player]);
                    rounds.get_mut(&r).unwrap().0[i].claimed = true;
                    passed += 1;
                } else {
                    g.test.execute_expect_failure(tx, vec![players[e.player].proof.clone()]);
                    refused += 1;
                }
            },
            _ => {
                epoch += next(3);
                g.set_epoch(epoch);
                continue;
            },
        }
        // The pot holds exactly the unsettled stakes, the unclaimed prizes, the jackpot and the forfeits.
        let held: u128 = rounds.values().map(|(entries, prize)| match prize {
            None => u128::from(STAKE) * entries.len() as u128,
            Some(p) => p * entries.iter().filter(|e| e.won && !e.claimed).count() as u128,
        }).sum();
        let (_, pot, on_chain_jackpot, on_chain_forfeited) = g.status(&reader);
        assert_eq!((pot, on_chain_jackpot, on_chain_forfeited), (held + jackpot + forfeited, jackpot, forfeited), "pot, jackpot and forfeits");
    }
    assert!(passed > 30 && refused > 15, "the run should exercise both: {passed} passed, {refused} refused");
}
