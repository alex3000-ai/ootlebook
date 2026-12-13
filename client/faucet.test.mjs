import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const FAUCET = "component_" + "fa".repeat(32);
const ME = { component: "component_" + "aa".repeat(32), key: "bb".repeat(32) };
const dir = mkdtempSync(join(tmpdir(), "ootlebook-faucet-"));
writeFileSync(join(dir, "dep.json"), JSON.stringify({ component: "component_" + "ab".repeat(32), faucet: { component: FAUCET } }));
process.env.OOTLEBOOK_DEPLOYMENT = join(dir, "dep.json");
const { claim, claimFeeInstructions } = await import("./faucet.mjs");

test("a claim pays its fee from the claimed coins, into a new account or an existing one", () => {
  const fresh = claimFeeInstructions(FAUCET, { ...ME, exists: false }, 5500);
  assert.deepEqual(fresh.map((i) => Object.keys(i)[0]), ["CallMethod", "PutLastInstructionOutputOnWorkspace", "CreateAccount", "PutLastInstructionOutputOnWorkspace", "CallMethod"]);
  assert.deepEqual([fresh[0].CallMethod.call, fresh[0].CallMethod.method], [{ Address: FAUCET }, "claim"]);
  assert.deepEqual(fresh[2].CreateAccount, { owner_public_key: ME.key, owner_rule: null, access_rules: null, bucket_workspace_id: { id: 0, offset: null } });
  assert.deepEqual([fresh[4].CallMethod.call, fresh[4].CallMethod.method], [{ Workspace: 1 }, "pay_fee"], "walletd can't look up an account not on the chain");
  assert.deepEqual(claimFeeInstructions(FAUCET, { ...ME, exists: true }, 5500)[4].CallMethod.call, { Address: ME.component });
});

/** claim() against a fake indexer and walletd; returns the walletd methods it called, or the error. */
async function fakeClaim({ balance = 5_000_000, claimed = false, epoch = 100, claimsInEpoch = 0, chips = false }) {
  const tag = (t, hex) => ({ "@cbor": "tag", tag: t, value: { "@cbor": "bytes", hex } });
  const substates = {
    [FAUCET]: { Component: { body: { state: [chips ? tag(131, "c4".repeat(32)) : tag(132, "01".repeat(32)), tag(131, "02".repeat(32)), 1_200_000, 2, 100, claimsInEpoch] } } },
    ["vault_" + "01".repeat(32)]: { Vault: { resource_container: { Stealth: { revealed_amount: String(balance) } } } },
    ...(claimed ? { [`nft_${"02".repeat(32)}_uuid_${ME.key}`]: { NonFungible: {} } } : {}),
  };
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const path = new URL(url).pathname;
    const body = path === "/network" ? { network_byte: 38, epoch } : path === "/epoch-manager/stats" ? { current_epoch: epoch } : substates[path.replace("/substates/", "")] && { state: { up: { substate: substates[path.replace("/substates/", "")] } } };
    return { ok: !!body, status: body ? 200 : 404, json: async () => body };
  };
  const calls = [];
  const rpc = async (method, params) => {
    calls.push({ method, fee: params?.transaction?.V1?.fee_instructions, main: params?.transaction?.V1?.instructions });
    if (method === "accounts.get") return { account: { component_address: ME.component, owner_public_key: ME.key, owner_key_id: { Derived: { index: 3 } } } };
    return { required_fees: 4000, result: { Accept: {} } };
  };
  try {
    return { result: await claim(rpc, FAUCET, "newcomer", { live: false }), calls };
  } catch (error) {
    return { error, calls };
  } finally {
    globalThis.fetch = real;
  }
}

test("claim refuses before sending when the faucet wouldn't pay, and otherwise dry-runs the claim", async () => {
  for (const [state, why] of [[{ claimed: true }, /already claimed/], [{ balance: 1_000_000 }, /needs a top-up/], [{ claimsInEpoch: 2 }, /used up/]]) {
    const { error, calls } = await fakeClaim(state);
    assert.match(error?.message ?? "", why);
    assert.ok(!calls.some((c) => c.method.startsWith("transactions.")), "nothing was sent");
  }
  const { result, calls } = await fakeClaim({ claimsInEpoch: 2, epoch: 101 });
  assert.deepEqual(result, { dry_run: true, required_fee: 4000 }, "a new epoch's claims start again");
  assert.deepEqual(calls.at(-1).fee.at(-1).CallMethod.call, { Workspace: 1 }, "the account isn't on the chain");
});

test("on mainnet the faucet mints play chips: an ordinary call into the account, its fee paid from the account's TARI", async () => {
  const { result, calls } = await fakeClaim({ chips: true, balance: 0 });
  assert.deepEqual(result, { dry_run: true, required_fee: 4000 }, "a chip faucet never runs dry");
  const { fee, main } = calls.at(-1);
  assert.deepEqual(fee.map((i) => [i.CallMethod.call, i.CallMethod.method]), [[{ Address: ME.component }, "pay_fee"]]);
  assert.deepEqual(main.filter((i) => i.CallMethod).map((i) => [i.CallMethod.call, i.CallMethod.method]), [[{ Address: FAUCET }, "claim"], [{ Address: ME.component }, "deposit"]]);
});

