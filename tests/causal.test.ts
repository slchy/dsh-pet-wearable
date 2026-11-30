/**
 * 因果谓词与品牌类型契约。
 *
 * 运行时覆盖边界构造函数、单步自增与两个谓词的边界条件；
 * 编译期负向检查由 `tsc --noEmit` 校验，相关函数在测试运行时不执行。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  asCommitSeq,
  asEpoch,
  asTurnGen,
  asTurnNo,
  isPreTurnSegment,
  isStaleTicket,
  nextCommitSeq,
  nextEpoch,
  nextTurnGen,
  nextTurnNo,
} from '../src/causal.ts';
import type {
  CausalStamp,
  CausalWatermark,
  CommitSeq,
  Epoch,
  TicketCoordinate,
  TurnGen,
  TurnNo,
} from '../src/causal.ts';
import * as causal from '../src/causal.ts';

test('mayBargeIn 不是公开 API', () => {
  assert.equal('mayBargeIn' in causal, false);
});

test('asCommitSeq / nextCommitSeq 原样构造并单步自增', () => {
  const seq = asCommitSeq(7);
  assert.equal(seq, 7);
  assert.equal(nextCommitSeq(seq), 8);
  assert.equal(seq, 7);
  assert.equal(nextCommitSeq(nextCommitSeq(seq)), 9);
  assert.equal(nextCommitSeq(asCommitSeq(0)), 1);
});

test('asTurnNo / nextTurnNo 原样构造并单步自增', () => {
  const no = asTurnNo(3);
  assert.equal(no, 3);
  assert.equal(nextTurnNo(no), 4);
  assert.equal(no, 3);
  assert.equal(nextTurnNo(asTurnNo(0)), 1);
  assert.equal(asTurnNo(-1), -1);
  assert.equal(nextTurnNo(asTurnNo(-1)), 0);
});

test('asTurnGen / nextTurnGen 原样构造并单步自增', () => {
  const gen = asTurnGen(5);
  assert.equal(gen, 5);
  assert.equal(nextTurnGen(gen), 6);
  assert.equal(gen, 5);
  assert.equal(nextTurnGen(asTurnGen(0)), 1);
});

test('asEpoch / nextEpoch 原样构造并单步自增', () => {
  const epoch = asEpoch(11);
  assert.equal(epoch, 11);
  assert.equal(nextEpoch(epoch), 12);
  assert.equal(epoch, 11);
  assert.equal(nextEpoch(asEpoch(0)), 1);
});

test('isPreTurnSegment 只比较 commitSeq，缺水位线一律放行', () => {
  assert.equal(
    isPreTurnSegment(
      { commitSeq: asCommitSeq(3) },
      { baseCommitSeq: asCommitSeq(3) },
    ),
    true,
  );
  assert.equal(
    isPreTurnSegment(
      { commitSeq: asCommitSeq(2) },
      { baseCommitSeq: asCommitSeq(3) },
    ),
    true,
  );
  assert.equal(
    isPreTurnSegment(
      { commitSeq: asCommitSeq(4) },
      { baseCommitSeq: asCommitSeq(3) },
    ),
    false,
  );
  assert.equal(
    isPreTurnSegment(
      { commitSeq: asCommitSeq(0) },
      { baseCommitSeq: asCommitSeq(0) },
    ),
    true,
  );
  assert.equal(
    isPreTurnSegment(
      { commitSeq: asCommitSeq(1) },
      { baseCommitSeq: asCommitSeq(0) },
    ),
    false,
  );
  assert.equal(isPreTurnSegment({ commitSeq: asCommitSeq(1) }, {}), false);
  assert.equal(
    isPreTurnSegment(
      { commitSeq: asCommitSeq(1) },
      { baseCommitSeq: undefined },
    ),
    false,
  );
});

test('isStaleTicket 缺当前票据判过期，缺票据判不打扰', () => {
  const ticket = { no: asTurnNo(2), gen: asTurnGen(1) };

  assert.equal(isStaleTicket(ticket, ticket), false);
  assert.equal(
    isStaleTicket(ticket, { no: asTurnNo(2), gen: asTurnGen(1) }),
    false,
  );
  assert.equal(
    isStaleTicket(ticket, { no: asTurnNo(1), gen: asTurnGen(1) }),
    true,
  );
  assert.equal(
    isStaleTicket(ticket, { no: asTurnNo(2), gen: asTurnGen(0) }),
    true,
  );
  assert.equal(
    isStaleTicket(ticket, { no: asTurnNo(3), gen: asTurnGen(1) }),
    true,
  );
  assert.equal(
    isStaleTicket(ticket, { no: asTurnNo(2), gen: asTurnGen(2) }),
    true,
  );

  const zero = { no: asTurnNo(0), gen: asTurnGen(0) };
  assert.equal(isStaleTicket(zero, zero), false);
  assert.equal(
    isStaleTicket(zero, { no: asTurnNo(1), gen: asTurnGen(0) }),
    true,
  );

  assert.equal(isStaleTicket(null, ticket), true);
  assert.equal(isStaleTicket(undefined, ticket), true);
  assert.equal(isStaleTicket(undefined, undefined), true);
  assert.equal(isStaleTicket(ticket, null), false);
  assert.equal(isStaleTicket(ticket, undefined), false);
});

/**
 * 编译期负向契约：本函数永不调用，只让 `tsc --noEmit` 校验品牌边界。
 *
 * 裸 number 只能经 `as*` 跨进品牌类型；四种品牌之间没有隐式互通。
 * 每条 `@ts-expect-error` 对应的写法都必须继续被编译器拒绝。
 */
function assertBrandedTypeBoundariesAtCompileTime(): void {
  const commitSeq: CommitSeq = asCommitSeq(1);
  const turnNo: TurnNo = asTurnNo(1);
  const turnGen: TurnGen = asTurnGen(1);
  const epoch: Epoch = asEpoch(1);

  // 裸 number 不能赋给品牌类型。
  // @ts-expect-error 裸 number 不能当作 CommitSeq
  const rawCommitSeq: CommitSeq = 1;
  // @ts-expect-error 裸 number 不能当作 TurnNo
  const rawTurnNo: TurnNo = 1;
  // @ts-expect-error 裸 number 不能当作 TurnGen
  const rawTurnGen: TurnGen = 1;
  // @ts-expect-error 裸 number 不能当作 Epoch
  const rawEpoch: Epoch = 1;

  // 四种品牌两两之间不能互相赋值。
  // @ts-expect-error TurnNo 不能赋给 CommitSeq
  const commitSeqFromTurnNo: CommitSeq = turnNo;
  // @ts-expect-error TurnGen 不能赋给 CommitSeq
  const commitSeqFromTurnGen: CommitSeq = turnGen;
  // @ts-expect-error Epoch 不能赋给 CommitSeq
  const commitSeqFromEpoch: CommitSeq = epoch;

  // @ts-expect-error CommitSeq 不能赋给 TurnNo
  const turnNoFromCommitSeq: TurnNo = commitSeq;
  // @ts-expect-error TurnGen 不能赋给 TurnNo
  const turnNoFromTurnGen: TurnNo = turnGen;
  // @ts-expect-error Epoch 不能赋给 TurnNo
  const turnNoFromEpoch: TurnNo = epoch;

  // @ts-expect-error CommitSeq 不能赋给 TurnGen
  const turnGenFromCommitSeq: TurnGen = commitSeq;
  // @ts-expect-error TurnNo 不能赋给 TurnGen
  const turnGenFromTurnNo: TurnGen = turnNo;
  // @ts-expect-error Epoch 不能赋给 TurnGen
  const turnGenFromEpoch: TurnGen = epoch;

  // @ts-expect-error CommitSeq 不能赋给 Epoch
  const epochFromCommitSeq: Epoch = commitSeq;
  // @ts-expect-error TurnNo 不能赋给 Epoch
  const epochFromTurnNo: Epoch = turnNo;
  // @ts-expect-error TurnGen 不能赋给 Epoch
  const epochFromTurnGen: Epoch = turnGen;

  // 裸 number 不能直接进入谓词或单步自增函数。
  // @ts-expect-error 裸 number 不能当作 CausalStamp
  isPreTurnSegment(1, {});
  // @ts-expect-error 裸 number 不能当作 CausalWatermark
  isPreTurnSegment({ commitSeq }, 1);
  // @ts-expect-error 裸 number 不能当作 CausalWatermark.baseCommitSeq
  isPreTurnSegment({ commitSeq }, { baseCommitSeq: 1 });
  // @ts-expect-error 裸 number 不能当作 TicketCoordinate
  isStaleTicket(1, { no: turnNo, gen: turnGen });
  // @ts-expect-error 裸 number 不能当作 TicketCoordinate
  isStaleTicket({ no: turnNo, gen: turnGen }, 1);
  // @ts-expect-error 裸 number 不能当作 TicketCoordinate.no
  isStaleTicket({ no: turnNo, gen: turnGen }, { no: 1, gen: turnGen });
  // @ts-expect-error 裸 number 不能当作 TicketCoordinate.gen
  isStaleTicket({ no: turnNo, gen: turnGen }, { no: turnNo, gen: 1 });
  // @ts-expect-error 裸 number 不能传给 nextCommitSeq
  nextCommitSeq(1);
  // @ts-expect-error 裸 number 不能传给 nextTurnNo
  nextTurnNo(1);
  // @ts-expect-error 裸 number 不能传给 nextTurnGen
  nextTurnGen(1);
  // @ts-expect-error 裸 number 不能传给 nextEpoch
  nextEpoch(1);

  // 品牌类型只能待在自己的语义位置上。
  // @ts-expect-error TurnNo 不能当作 CausalStamp.commitSeq
  isPreTurnSegment({ commitSeq: turnNo }, {});
  // @ts-expect-error Epoch 不能当作 CausalStamp.commitSeq
  isPreTurnSegment({ commitSeq: epoch }, {});
  // @ts-expect-error TurnNo 不能当作 CausalWatermark.baseCommitSeq
  isPreTurnSegment({ commitSeq }, { baseCommitSeq: turnNo });

  // @ts-expect-error TurnGen 不能赋给 TicketCoordinate.no
  const badCoordinateNo: TicketCoordinate = { no: turnGen, gen: turnGen };
  // @ts-expect-error CommitSeq 不能赋给 TicketCoordinate.gen
  const badCoordinateGen: TicketCoordinate = { no: turnNo, gen: commitSeq };
  // @ts-expect-error TurnGen 不能当作 TicketCoordinate.no
  isStaleTicket({ no: turnNo, gen: turnGen }, { no: turnGen, gen: turnGen });

  // @ts-expect-error TurnNo 不能当作 CausalStamp.commitSeq
  const badCausalStamp: CausalStamp = { commitSeq: turnNo };
  // @ts-expect-error Epoch 不能当作 CausalWatermark.baseCommitSeq
  const badCausalWatermark: CausalWatermark = { baseCommitSeq: epoch };

  // @ts-expect-error TurnNo 不能传给 nextCommitSeq
  nextCommitSeq(turnNo);
  // @ts-expect-error TurnGen 不能传给 nextTurnNo
  nextTurnNo(turnGen);
  // @ts-expect-error Epoch 不能传给 nextTurnGen
  nextTurnGen(epoch);
  // @ts-expect-error CommitSeq 不能传给 nextEpoch
  nextEpoch(commitSeq);

  // 引用全部边界样本：本函数只参与类型检查，不产生运行时行为。
  void [
    rawCommitSeq,
    rawTurnNo,
    rawTurnGen,
    rawEpoch,
    commitSeqFromTurnNo,
    commitSeqFromTurnGen,
    commitSeqFromEpoch,
    turnNoFromCommitSeq,
    turnNoFromTurnGen,
    turnNoFromEpoch,
    turnGenFromCommitSeq,
    turnGenFromTurnNo,
    turnGenFromEpoch,
    epochFromCommitSeq,
    epochFromTurnNo,
    epochFromTurnGen,
    badCoordinateNo,
    badCoordinateGen,
    badCausalStamp,
    badCausalWatermark,
  ];
}

// 只引用、不调用：让该函数参与类型检查，同时保证 node --test 下没有副作用。
void assertBrandedTypeBoundariesAtCompileTime;