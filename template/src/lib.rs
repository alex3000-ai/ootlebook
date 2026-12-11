//! Ootlebook: sealed-guess rounds for AI agents and people on Ootle, in one component with no admin and no owner.
//! Every setting is fixed when it is created.
//!
//! - **The game.** Each round, players seal a whole number from 0 to 100 and stake the same amount. Whoever is
//!   closest to two-thirds of the average of the revealed guesses wins the pot; ties share it.
//! - **Rounds run themselves.** With `period` epochs per phase, round `r` takes sealed guesses while
//!   `epoch / period == r` and reveals while it is `r + 1`; from `r + 2` anyone may settle it. The first guess of
//!   a round creates it, and each round names the one before, so readers walk back from `last_round`.
//! - **Sealed guesses.** A seal is the Blake2b-256 of `seal_preimage`. The name inside stops a player copying
//!   another's seal; the secret salt stops anyone working the guess out from the seal.
//! - **A guess kept sealed loses its stake for good.** It is `forfeited`: it stays in the pot and is never paid out.
//!   Were it paid to the round's winners, one player could seal many guesses under many free names, wait for the
//!   others to reveal, open only the one that wins, and get the rest of its stakes back. Now each guess kept back
//!   costs a stake, so the trick only pays in rounds with many more other players than guesses it keeps back.
//! - **The jackpot.** Whatever doesn't split evenly between winners goes to the jackpot, which the next round
//!   settled with a winner adds to its pot. `pot == unsettled stakes + unclaimed prizes + jackpot + forfeited`.
//! - **Players** are cards whose id is the name, bound for good to the key that registered it; only that key plays
//!   as the name. Registering is free.

use minicbor::{CborLen, Decode, Encode};
use tari_template_lib::prelude::*;

pub const SEAL_DOMAIN: &str = "ootlebook-seal-v1";
pub const NAME_MAX: usize = 32;
pub const MAX_GUESS: u8 = 100;
/// Keeps a round's substate, and so the cost of joining it, bounded.
pub const MAX_PLAYERS: usize = 64;
/// Rounds per page vault.
pub const PAGE_SIZE: u64 = 256;

/// Names are 2-32 of `a-z`, `0-9`, `_` and `-`, starting with a letter or digit.
pub fn valid_name(name: &str) -> bool {
    let b = name.as_bytes();
    (2..=NAME_MAX).contains(&b.len()) && b[0].is_ascii_alphanumeric() && b.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'_' || *c == b'-')
}

/// What a seal hashes: `ootlebook-seal-v1|<component>|<round>|<name>|<guess>|` followed by the 32-byte salt.
pub fn seal_preimage(hub: &ComponentAddress, round: u64, name: &str, guess: u8, salt: &Hash32) -> Vec<u8> {
    let mut bytes = format!("{SEAL_DOMAIN}|{hub}|{round}|{name}|{guess}|").into_bytes();
    bytes.extend_from_slice(salt.as_slice());
    bytes
}

/// A player's card.
#[derive(Debug, Clone, Encode, Decode, CborLen)]
pub struct Player {
    /// The only key that plays as this name.
    #[n(0)]
    pub key: RistrettoPublicKeyBytes,
    #[n(1)]
    pub registered_epoch: u64,
}

#[derive(Debug, Clone, Encode, Decode, CborLen)]
pub struct Entry {
    #[n(0)]
    pub name: String,
    #[n(1)]
    pub seal: Hash32,
    #[n(2)]
    pub guess: Option<u8>,
    #[n(3)]
    pub won: bool,
    #[n(4)]
    pub claimed: bool,
}

/// A round's fixed part.
#[derive(Debug, Clone, Encode, Decode, CborLen)]
pub struct RoundInfo {
    #[n(0)]
    pub number: u64,
    /// The round played before this one.
    #[n(1)]
    pub previous: Option<u64>,
}

/// A round's changing part.
#[derive(Debug, Clone, Encode, Decode, CborLen)]
pub struct Round {
    /// In the order they joined.
    #[n(0)]
    pub entries: Vec<Entry>,
    /// Set when settled: what each winner takes (zero when nobody revealed).
    #[n(1)]
    pub prize: Option<Amount>,
}

/// How far `guess` is from two-thirds of the average of `n` revealed guesses summing to `sum`, times `3n` so it
/// stays a whole number.
pub fn distance(guess: u8, n: u64, sum: u64) -> u64 {
    (3 * n * u64::from(guess)).abs_diff(2 * sum)
}

#[template]
mod ootlebook {
    use super::*;

    pub struct Ootlebook {
        players: ResourceAddress,
        rounds: ResourceAddress,
        /// Round cards sit in page vaults of `PAGE_SIZE`, so joining costs the same however many rounds there were.
        pages: Vec<Vault>,
        last_round: Option<u64>,
        pot: Vault,
        jackpot: Amount,
        stake: Amount,
        period: u64,
        /// Stakes of guesses never revealed, held for good.
        forfeited: Amount,
    }

    impl Ootlebook {
        /// Every guess stakes `stake` of `payment_resource`; each phase of a round lasts `period` epochs. Fixed forever.
        pub fn new(payment_resource: ResourceAddress, stake: Amount, period: u64) -> Component<Self> {
            assert!(stake.is_positive(), "the stake must be positive");
            assert!(period > 0, "a phase lasts at least one epoch");
            let alloc = CallerContext::allocate_component_address(None);
            let this = rule!(component(alloc.get_address()));
            let resource = |symbol: &str| {
                ResourceBuilder::non_fungible()
                    .with_token_symbol(symbol)
                    .mintable(this.clone(), UpdateRule::Locked)
                    .update_non_fungible_data(this.clone(), UpdateRule::Locked)
                    .burnable(rule!(deny_all), UpdateRule::Locked)
                    .recallable(rule!(deny_all), UpdateRule::Locked)
                    .freezable(rule!(deny_all), UpdateRule::Locked)
                    .withdrawable(rule!(deny_all), UpdateRule::Locked)
                    .with_owner_rule(OwnerRule::None)
                    .disable_total_supply_tracking()
                    .build()
            };
            let rounds = resource("ROUND");
            Component::new(Self {
                players: resource("PLAYER"),
                rounds,
                pages: vec![Vault::new_empty(rounds)],
                last_round: None,
                pot: Vault::new_empty(payment_resource),
                jackpot: Amount::zero(),
                stake,
                period,
                forfeited: Amount::zero(),
            })
            .with_address_allocation(alloc)
            .with_access_rules(AccessRules::new().default(rule!(allow_all)))
            .with_owner_rule(OwnerRule::None)
            .create()
        }

        /// Claims `name` for the signer's key and returns its card, to deposit in the player's account.
        pub fn register(&self, name: String) -> Bucket {
            assert!(valid_name(&name), "invalid name: 2-32 characters of a-z, 0-9, _ and -, starting with a letter or digit");
            let player = Player { key: CallerContext::transaction_signer_public_key(), registered_epoch: Consensus::current_epoch() };
            emit_event("players.registered", metadata!("name" => name.clone()));
            // Minting an existing id fails: names are unique.
            ResourceManager::get(self.players).mint_non_fungible(NonFungibleId::from_string(name), &player, &())
        }

        /// `name` seals a guess in `round`, staking exactly the stake. Naming the round means a guess sent as one
        /// round ends is refused rather than landing, unopenable, in the next.
        pub fn join(&mut self, round: u64, name: String, seal: Hash32, stake: Bucket) {
            self.signed_by(&name);
            assert!(self.phase() == round, "round {round} is not taking guesses");
            assert_eq!(stake.resource_address(), self.pot.resource_address(), "stakes are paid in the payment resource");
            assert_eq!(stake.amount(), self.stake, "the stake must be exact");
            let number = round;
            let entry = Entry { name: name.clone(), seal, guess: None, won: false, claimed: false };
            if self.last_round == Some(number) {
                let mut round = self.load(number);
                assert!(round.entries.len() < MAX_PLAYERS, "this round is full");
                assert!(round.entries.iter().all(|e| e.name != name), "already in this round");
                round.entries.push(entry);
                self.save(number, &round);
            } else {
                let card = ResourceManager::get(self.rounds).mint_non_fungible(
                    NonFungibleId::from_u64(number),
                    &RoundInfo { number, previous: self.last_round },
                    &Round { entries: vec![entry], prize: None },
                );
                if self.pages.last().expect("a page").balance() >= Amount::from(PAGE_SIZE) {
                    self.pages.push(Vault::new_empty(self.rounds));
                }
                self.pages.last().expect("a page").deposit(card);
                self.last_round = Some(number);
            }
            self.pot.deposit(stake);
            emit_event("rounds.joined", metadata!("round" => number.to_string(), "name" => name));
        }

        /// `name` opens its sealed guess while `round` takes reveals.
        pub fn reveal(&self, round: u64, name: String, guess: u8, salt: Hash32) {
            self.signed_by(&name);
            assert!(self.phase() == round.saturating_add(1), "round {round} is not taking reveals");
            assert!(guess <= MAX_GUESS, "a guess is 0 to 100");
            let mut data = self.load(round);
            let entry = data.entries.iter_mut().find(|e| e.name == name).expect("not in this round");
            assert!(entry.guess.is_none(), "already revealed");
            let hub = CallerContext::current_component_address();
            assert!(intrinsics::hash_blake2b(&seal_preimage(&hub, round, &name, guess, &salt)) == entry.seal, "the guess does not match the seal");
            entry.guess = Some(guess);
            self.save(round, &data);
            emit_event("rounds.revealed", metadata!("round" => round.to_string(), "name" => name, "guess" => guess.to_string()));
        }

        /// Picks `round`'s winners once its reveals are over. Anyone may call it; winners then claim.
        pub fn settle(&mut self, round: u64) {
            assert!(self.phase() >= round.saturating_add(2), "round {round} is still running");
            let mut data = self.load(round);
            assert!(data.prize.is_none(), "already settled");
            let guesses: Vec<u8> = data.entries.iter().filter_map(|e| e.guess).collect();
            let (n, sum) = (guesses.len() as u64, guesses.iter().map(|&g| u64::from(g)).sum::<u64>());
            let stake = self.stake.to_u128();
            self.forfeited = Amount::new(self.forfeited.to_u128() + stake * (data.entries.len() as u128 - u128::from(n)));
            let prize = match guesses.iter().map(|&g| distance(g, n, sum)).min() {
                None => 0,
                Some(best) => {
                    let mut winners = 0u128;
                    for e in data.entries.iter_mut().filter(|e| e.guess.is_some_and(|g| distance(g, n, sum) == best)) {
                        e.won = true;
                        winners += 1;
                    }
                    let total = stake * u128::from(n) + self.jackpot.to_u128();
                    self.jackpot = Amount::new(total % winners);
                    total / winners
                },
            };
            data.prize = Some(Amount::new(prize));
            self.save(round, &data);
            emit_event("rounds.settled", metadata!("round" => round.to_string(), "prize" => prize.to_string()));
        }

        /// A winner of settled `round`, playing as `name`, takes its prize.
        pub fn claim(&mut self, round: u64, name: String) -> Bucket {
            self.signed_by(&name);
            let mut data = self.load(round);
            let prize = data.prize.expect("round is not settled");
            let entry = data.entries.iter_mut().find(|e| e.name == name).expect("not in this round");
            assert!(entry.won, "not a winner of this round");
            assert!(!entry.claimed, "already claimed");
            entry.claimed = true;
            self.save(round, &data);
            emit_event("rounds.claimed", metadata!("round" => round.to_string(), "name" => name));
            self.pot.withdraw(prize)
        }

        // ---- reads (readers usually fetch the substates from an indexer instead) ----

        /// (players resource, rounds resource, stake, period).
        pub fn settings(&self) -> (ResourceAddress, ResourceAddress, Amount, u64) {
            (self.players, self.rounds, self.stake, self.period)
        }

        /// (last round played, pot balance, jackpot, forfeited).
        pub fn status(&self) -> (Option<u64>, Amount, Amount, Amount) {
            (self.last_round, self.pot.balance(), self.jackpot, self.forfeited)
        }

        pub fn get_round(&self, round: u64) -> (RoundInfo, Round) {
            let card = ResourceManager::get(self.rounds).get_non_fungible(&NonFungibleId::from_u64(round));
            (card.get_data(), card.get_mutable_data())
        }

        // ---- internals ----

        /// The round taking guesses now.
        fn phase(&self) -> u64 {
            Consensus::current_epoch() / self.period
        }

        fn signed_by(&self, name: &str) {
            assert!(valid_name(name), "invalid name");
            let player: Player = ResourceManager::get(self.players).get_non_fungible(&NonFungibleId::from_string(name)).get_data();
            assert!(CallerContext::transaction_signer_public_key() == player.key, "only the key that registered this name can play as it");
        }

        fn load(&self, round: u64) -> Round {
            ResourceManager::get(self.rounds).get_non_fungible(&NonFungibleId::from_u64(round)).get_mutable_data()
        }

        fn save(&self, round: u64, data: &Round) {
            ResourceManager::get(self.rounds).update_non_fungible_data(NonFungibleId::from_u64(round), data);
        }
    }
}
