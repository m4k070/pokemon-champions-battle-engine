// 学習済みの勝率予測。
//
// 線形（ロジスティック回帰）は log-loss 0.530 / AUC 0.805 だったが、LightGBM は
// 0.443 / 0.877 まで上がる（試合単位の交差検証）。差のほとんどは
// 交互作用で、手で設計した交互作用を足しても 0.004 しか詰まらなかった。
// そこで木を JSON に書き出し、TS 側で走査する（外部依存なし）。
//
// 学習済みの木（JSON）はエンジンに含めない。学習・評価用のリポジトリが持ち、
// makeVectorEvaluator / makeValueEvaluator で勝率関数にして ValueSearchBattleAgent に渡す。
import type { BattleContext } from './battle-agent.js';
import { extractFeatures } from './features.js';
import type { FeatureVector } from './features.js';
import { assertTreeSchema, DECLARED_FEATURE_DEFAULTS, LEGACY_FEATURE_COMPUTERS, FEATURE_SCHEMA_HASH } from './feature-schema.js';
import type { PlayerDamageAggregate } from './player-damage.js';

export type TreeNode = { f: number; t: number; l: number; r: number } | { v: number };

export interface TreeModel {
  features: string[];
  trees: TreeNode[][];
}

// 木の JSON から、特徴量ベクトル → 勝率 の関数を作る。
export function makeVectorEvaluator(model: TreeModel, source: string): (features: FeatureVector) => number {
  const features = model.features;
  const trees = model.trees;
  // 木が参照する列は、抽出に存在するか DECLARED_FEATURE_DEFAULTS に宣言されていること。
  // ここで落ちるのは「列名を変えたのに木を学習し直していない」状態（黙って0で埋めない）。
  assertTreeSchema(features, source);
  return (vector: FeatureVector): number => {
    const values = features.map((name) => {
      const value = vector[name] ?? DECLARED_FEATURE_DEFAULTS[name];
      if (value === undefined) {
        throw new Error(
          `特徴量 ${name} が抽出結果に無い（抽出スキーマ ${FEATURE_SCHEMA_HASH} と V の参照列が不一致）`,
        );
      }
      return value;
    });

    let raw = 0;
    for (const nodes of trees) {
      let index = 0;
      for (let step = 0; step < 64; step++) {
        const node = nodes[index];
        if (!('f' in node)) {
          raw += node.v;
          break;
        }
        index = values[node.f] <= node.t ? node.l : node.r;
      }
    }
    return 1 / (1 + Math.exp(-raw));
  };
}

// 木に入力するベクトル。77列の抽出に、木が参照する旧列（context から計算）を足す。
// ここを飛ばすと旧 V は「天候を常に0と見る」専門家になり、天候下で手を誤る
// （run4/run5 の maximin がその状態だった）。
export function valueInputs(context: BattleContext, estAggregate: PlayerDamageAggregate = 'best'): FeatureVector {
  const features = extractFeatures(context, estAggregate);
  for (const [name, compute] of Object.entries(LEGACY_FEATURE_COMPUTERS)) {
    if (!(name in features)) features[name] = compute(context);
  }
  return features;
}

// 木の JSON から、局面 → 勝率 の関数を作る（ValueSearchBattleAgent の evaluate に渡す形）。
export function makeValueEvaluator(model: TreeModel, source: string, estAggregate: PlayerDamageAggregate = 'best'): (context: BattleContext) => number {
  const vector = makeVectorEvaluator(model, source);
  return (context) => vector(valueInputs(context, estAggregate));
}
