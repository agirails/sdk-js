/**
 * CID validation on the dispute escalation path.
 *
 * Consumes the shared cross-SDK fixture
 * `test-vectors/dispute/cid-validation-vectors.json`. For every call that
 * forwards a CID to BondEscalation, and for each CID field:
 *   - every `accept` vector reaches the contract call (mock), and
 *   - every `reject` vector throws InvalidCIDError naming the field BEFORE any
 *     contract read, approve or send is recorded.
 */

import fs from 'fs';
import path from 'path';
import { Interface } from 'ethers';

import BondEscalationABI from '../src/abi/BondEscalation.json';
import IOptimisticOracleV3ABI from '../src/abi/IOptimisticOracleV3.json';
import ERC20ABI from '../src/abi/ERC20.json';
import { BondEscalationClient, IBondEscalationContract } from '../src/dispute/BondEscalation';
import {
  UMAHelper,
  UMA_BOND,
  IDisputeContract,
  IERC20Contract,
  IOptimisticOracleV3Contract,
} from '../src/dispute/UMAHelper';
import {
  AIRuling,
  Ruling,
  computeEvidenceRefHash,
  computeReasoningRefHash,
} from '../src/types/dispute';
import { InvalidCIDError } from '../src/errors';
import { MAX_CID_LENGTH } from '../src/utils/validation';

interface CidVector {
  name: string;
  cid: string;
}
interface CidVectorFile {
  version: number;
  maxLength: number;
  accept: CidVector[];
  reject: CidVector[];
}

const VECTORS: CidVectorFile = JSON.parse(
  fs.readFileSync(
    path.resolve(__dirname, '../test-vectors/dispute/cid-validation-vectors.json'),
    'utf-8'
  )
);

const VALID_EVIDENCE = 'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi';
const VALID_REASONING = 'QmXoypizjW3WknFiJnKLwHCnL72vedxjQkDDP1mXWo6uco';
const DISPUTE_ID = '0x1234567890123456789012345678901234567890123456789012345678901234';
const ASSERTION_ID = '0xaaaa0000000000000000000000000000000000000000000000000000000000aa';
const DISPUTER = '0x000000000000000000000000000000000000bEEF';

type Field = 'evidenceCID' | 'reasoningCID';
const FIELDS: Field[] = ['evidenceCID', 'reasoningCID'];

interface Recorded {
  target: string;
  kind: 'send' | 'read';
  method: string;
  args: unknown[];
}

function recordingContract(
  target: string,
  iface: Interface,
  sink: Recorded[],
  reads: Record<string, (...a: unknown[]) => Promise<unknown>> = {}
): any {
  const contract: any = {
    interface: iface,
    getFunction(name: string) {
      const fn = (...args: unknown[]) => {
        iface.encodeFunctionData(name, args as any);
        sink.push({ target, kind: 'send', method: name, args });
        return Promise.resolve({
          hash: `0x${target}`,
          wait: async () => ({ hash: `0x${target}` }),
        });
      };
      (fn as any).estimateGas = async () => 100000n;
      return fn;
    },
  };
  for (const [name, impl] of Object.entries(reads)) {
    contract[name] = async (...args: unknown[]) => {
      sink.push({ target, kind: 'read', method: name, args });
      return impl(...args);
    };
  }
  return contract;
}

function cidsFor(field: Field, cid: string): { evidenceCID: string; reasoningCID: string } {
  return field === 'evidenceCID'
    ? { evidenceCID: cid, reasoningCID: VALID_REASONING }
    : { evidenceCID: VALID_EVIDENCE, reasoningCID: cid };
}

interface Entry {
  name: string;
  run(evidenceCID: string, reasoningCID: string, sink: Recorded[]): Promise<unknown>;
  sentMethod: string;
}

const ENTRIES: Entry[] = [
  {
    name: 'BondEscalationClient.submitAIRuling',
    sentMethod: 'submitAIRuling',
    run(evidenceCID, reasoningCID, sink) {
      const contract = recordingContract(
        'bondEscalation',
        new Interface(BondEscalationABI as any),
        sink
      ) as IBondEscalationContract;
      const client = new BondEscalationClient({
        address: '0x000000000000000000000000000000000000dEaD',
        signer: {} as any,
        contract,
      });
      const reasoningHash = '0x' + '11'.repeat(32);
      const bundleHash = '0x' + '22'.repeat(32);
      const ruling: AIRuling = {
        disputeId: DISPUTE_ID,
        ruling: Ruling.REQUESTER_WINS,
        confidence: 9500,
        splitBps: 0,
        timestamp: 1700000000,
        reasoningHash,
        bundleHash,
        evidenceRefHash: computeEvidenceRefHash(bundleHash, evidenceCID),
        reasoningRefHash: computeReasoningRefHash(reasoningHash, reasoningCID),
      };
      return client.submitAIRuling(ruling, evidenceCID, reasoningCID, ['0x' + 'ab'.repeat(65)]);
    },
  },
  {
    name: 'BondEscalationClient.escalateToUMA',
    sentMethod: 'escalateToUMA',
    run(evidenceCID, reasoningCID, sink) {
      const contract = recordingContract(
        'bondEscalation',
        new Interface(BondEscalationABI as any),
        sink
      ) as IBondEscalationContract;
      const client = new BondEscalationClient({
        address: '0x000000000000000000000000000000000000dEaD',
        signer: {} as any,
        contract,
      });
      return client.escalateToUMA(DISPUTE_ID, evidenceCID, reasoningCID);
    },
  },
  {
    name: 'UMAHelper.requesterForceDVM',
    sentMethod: 'escalateToUMA',
    run(evidenceCID, reasoningCID, sink) {
      const bondEscalation = recordingContract(
        'bondEscalation',
        new Interface(BondEscalationABI as any),
        sink,
        { disputeToAssertion: async () => ASSERTION_ID }
      ) as IDisputeContract;
      const oov3 = recordingContract(
        'oov3',
        new Interface(IOptimisticOracleV3ABI as any),
        sink,
        { getMinimumBond: async () => UMA_BOND }
      ) as IOptimisticOracleV3Contract;
      const usdc = recordingContract(
        'usdc',
        new Interface(ERC20ABI as any),
        sink
      ) as IERC20Contract;
      const helper = new UMAHelper({
        bondEscalationAddress: '0x000000000000000000000000000000000000BE11',
        oov3Address: '0x2aBf1Bd76655de80eDB3086114315Eec75AF500c',
        usdcAddress: '0x000000000000000000000000000000000000C0dc',
        signer: {} as any,
        bondEscalation,
        oov3,
        usdc,
      });
      return helper.requesterForceDVM(DISPUTE_ID, evidenceCID, reasoningCID, DISPUTER);
    },
  },
];

describe('dispute CID validation — shared vectors', () => {
  test('vector file is well-formed and matches MAX_CID_LENGTH', () => {
    expect(VECTORS.version).toBe(1);
    expect(VECTORS.maxLength).toBe(MAX_CID_LENGTH);
    expect(VECTORS.accept.length).toBeGreaterThan(0);
    expect(VECTORS.reject.length).toBeGreaterThan(0);
  });

  describe.each(ENTRIES.map((e) => [e.name, e] as const))('%s', (_name, entry) => {
    describe.each(FIELDS.map((f) => [f] as const))('%s', (field) => {
      test.each(VECTORS.accept.map((v) => [v.name, v.cid] as const))(
        'accepts %s and reaches the contract call',
        async (_vname, cid) => {
          const sink: Recorded[] = [];
          const { evidenceCID, reasoningCID } = cidsFor(field, cid);
          await entry.run(evidenceCID, reasoningCID, sink);
          const sent = sink.find((c) => c.kind === 'send' && c.method === entry.sentMethod);
          expect(sent).toBeDefined();
          expect(sent!.args).toContain(evidenceCID);
          expect(sent!.args).toContain(reasoningCID);
        }
      );

      test.each(VECTORS.reject.map((v) => [v.name, v.cid] as const))(
        'rejects %s with InvalidCIDError before any contract activity',
        async (_vname, cid) => {
          const sink: Recorded[] = [];
          const { evidenceCID, reasoningCID } = cidsFor(field, cid);
          let caught: unknown;
          try {
            await entry.run(evidenceCID, reasoningCID, sink);
          } catch (err) {
            caught = err;
          }
          expect(caught).toBeInstanceOf(InvalidCIDError);
          expect((caught as InvalidCIDError).details).toEqual({ field });
          expect((caught as Error).message).toContain(field);
          expect(sink).toEqual([]);
        }
      );
    });
  });
});
