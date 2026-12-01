const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const { IncomingMessage, ServerResponse } = require('node:http');
const { Duplex } = require('node:stream');
const { Script, createContext } = require('node:vm');
const Database = require('better-sqlite3');
const { createLottery, validatePrizeConfiguration, normalizePhone, milestoneCounts, undoEligibility, SCHEDULE, GOLD_BLOCKED_AGENCY_CODES } = require('../lottery');
const { migrateCampaign: migrateLottery } = require('../campaignSchema');

if (!isMainThread) {
  const db = new Database(workerData.dbPath);
  db.pragma('busy_timeout = 10000');
  db.pragma('foreign_keys = ON');
  const engine = createLottery(db, () => 0);
  parentPort.once('message', () => {
    try {
      parentPort.postMessage({ result: workerData.action === 'undo' ? engine.undo(workerData.id) : engine.spin(workerData.input) });
    } catch (error) {
      parentPort.postMessage({ error: error.code || error.message });
    } finally {
      db.close();
      parentPort.close();
    }
  });
  parentPort.postMessage({ ready: true });
} else {
  main().catch(error => { console.error(error); process.exitCode = 1; });
}

async function main() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dha-phone-v3-'));
  const oldBankCatalog = process.env.BANK_CATALOG_PATH;
  process.env.BANK_CATALOG_PATH = path.join(directory, 'test-banks.json');
  fs.writeFileSync(process.env.BANK_CATALOG_PATH, JSON.stringify([{ code: 'TEST', name: 'Ngân hàng kiểm thử' }]));
  process.env.DATABASE_PATH = path.join(directory, 'api.db');
  const db = require('../database');
  const openDatabases = new Set([db]);
  const { createSheetSync } = require('../syncWorker');
  const oldWebhook = process.env.GOOGLE_SHEET_WEBHOOK_URL;
  process.env.GOOGLE_SHEET_WEBHOOK_URL = 'https://example.invalid/test-only';
  let checks = 0;
  let sequence = 0;
  const phoneFor = number => `09${String(number).padStart(8, '0')}`;
  const expected = [null, 'MAYMAN2', 'MAYMAN2', 'MAYMAN1', 'MAYMAN1', 'MAYMAN2', 'CAOLON', 'MAYMAN1',
    'BA', 'CAOLON', 'MAYMAN2', 'MAYMAN2', 'MAYMAN1', 'CAOLON', 'MAYMAN2', 'MAYMAN1', 'MAYMAN1',
    'CAOLON', 'MAYMAN1', 'MAYMAN2', 'MAYMAN1', 'CAOLON', 'MAYMAN1', 'MAYMAN2', 'MAYMAN1',
    'MAYMAN1', 'MAYMAN1', 'MAYMAN2', 'MAYMAN1', 'CAOLON', 'MAYMAN1'];
  function input(database, phone = phoneFor(1), agencyCode = 'DL001') {
    const entryCode = `VERIFY${++sequence}`;
    database.prepare("INSERT INTO lucky_codes (code, status) VALUES (?, 'unused')").run(entryCode);
    return { phone, agencyCode, entryCode, bankName: 'Ngân hàng kiểm thử', bankAccountNumber: '00123456789',
      bankAccountHolderName: 'Nguyễn Văn Kiểm Thử', address: 'Số 123 Đường Cầu Giấy, Hà Nội', province: 'ignored', agencyName: 'ignored' };
  }
  function advance(database, engine, phone, target, agencyCode = 'DL001') {
    let current = database.prepare('SELECT spin_count FROM phone_participants WHERE phone = ?').get(phone)?.spin_count || 0;
    while (current < target) { engine.spin(input(database, phone, agencyCode)); current++; }
    return latest(database, phone);
  }
  function latest(database, phone = phoneFor(1)) {
    return database.prepare("SELECT * FROM spin_logs WHERE normalized_phone = ? AND status = 'active' ORDER BY spin_number DESC LIMIT 1").get(phone);
  }
  function snapshot(database) {
    return JSON.stringify(['prizes', 'lucky_codes', 'spin_logs', 'phone_participants', 'sqlite_sequence'].map(table => database.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()));
  }
  function rollback(database, operation, code) {
    const before = snapshot(database);
    assert.throws(operation, error => error.code === code || error.message === code);
    assert.equal(snapshot(database), before);
  }
  function close(database) { database.close(); openDatabases.delete(database); }
  async function check(name, operation) { await operation(); checks++; console.log(`PASS ${name}`); }
  function addAgency(database, code) {
    database.prepare('INSERT OR IGNORE INTO agencies (code, name, province, address) VALUES (?, ?, ?, ?)')
      .run(code, 'Đại lý kiểm thử', 'Hà Nội', 'Địa chỉ kiểm thử');
  }
  function seedMilestone(database, phone, milestone, prizeCode, agencyCode = 'DL001', ruleVersion = 'phone-v3') {
    const prize = database.prepare('SELECT * FROM prizes WHERE code = ?').get(prizeCode);
    const entry = input(database, phone);
    database.prepare('UPDATE prizes SET remaining_quantity = remaining_quantity - 1, used_quantity = used_quantity + 1 WHERE id = ?').run(prize.id);
    const result = database.prepare(`INSERT INTO spin_logs (normalized_phone, phone, spin_number, prize_id, prize_code,
      prize_name, rule_version, entry_code, agency_code, cycle_number, position_in_cycle)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`)
      .run(phone, phone, milestone, prize.id, prize.code, prize.name, ruleVersion, entry.entryCode, agencyCode, milestone);
    database.prepare("UPDATE lucky_codes SET status = 'used', spin_log_id = ? WHERE code = ?").run(result.lastInsertRowid, entry.entryCode);
    database.prepare(`INSERT INTO phone_participants VALUES (?, ?) ON CONFLICT(phone)
      DO UPDATE SET spin_count = MAX(spin_count, excluded.spin_count)`).run(phone, milestone);
  }
  function prepareMilestone(database, milestone, countA = 0, countB = 0) {
    for (let participant = 1; participant <= countA; participant++) {
      const phone = phoneFor(100 + participant);
      if (milestone === 25) seedMilestone(database, phone, 14, 'MAYMAN2');
      seedMilestone(database, phone, milestone, participant <= countB ? (milestone === 14 ? 'NHI' : 'NHAT') : (milestone === 14 ? 'MAYMAN2' : 'MAYMAN1'));
    }
    database.prepare('INSERT INTO phone_participants VALUES (?, ?)').run(phoneFor(1), milestone - 1);
    if (milestone === 25) seedMilestone(database, phoneFor(1), 14, 'MAYMAN2');
  }
  try {
    db.exec('UPDATE prizes SET remaining_quantity = 10000, total_quantity = 10000, used_quantity = 0');
    db.pragma('journal_mode = DELETE');
    const template = db.serialize();
    db.pragma('journal_mode = WAL');
    function fixture() {
      const database = new Database(template);
      openDatabases.add(database);
      database.pragma('foreign_keys = ON');
      return database;
    }

    await check('Ngân hàng: bắt buộc, danh mục, giữ số 0/tên có dấu và khóa ảnh chụp', () => {
      const database = fixture();
      const engine = createLottery(database);
      const entry = input(database);
      for (const field of ['bankName', 'bankAccountNumber', 'bankAccountHolderName']) {
        for (const value of [undefined, '', '  ', null, 123]) {
          rollback(database, () => engine.spin({ ...entry, [field]: value }), 'MISSING_FIELDS');
        }
      }
      rollback(database, () => engine.spin({ ...entry, bankName: 'Không trong danh mục' }), 'INVALID_BANK');
      rollback(database, () => engine.spin({ ...entry, bankName: 'TEST' }), 'INVALID_BANK');
      rollback(database, () => engine.spin({ ...entry, bankAccountNumber: '1'.repeat(101) }), 'INVALID_BANK_DETAILS');
      rollback(database, () => engine.spin({ ...entry, bankAccountHolderName: 'a\nb' }), 'INVALID_BANK_DETAILS');
      engine.spin({ ...entry, bankAccountHolderName: '  Nguyễn Thị Ánh  ', bankAccountNumber: '  00123456789  ' });
      const log = latest(database);
      assert.equal(log.bank_code, 'TEST');
      assert.equal(log.bank_name, entry.bankName);
      assert.equal(log.bank_account_number, '00123456789');
      assert.equal(log.bank_account_holder_name, 'Nguyễn Thị Ánh');
      assert.equal(Object.hasOwn(log, 'owner_name'), false);
      for (const column of ['bank_code', 'bank_name', 'bank_account_number', 'bank_account_holder_name']) {
        rollback(database, () => database.prepare(`UPDATE spin_logs SET ${column} = ? WHERE id = ?`).run('changed', log.id), 'SPIN_LOCKED');
      }
      close(database);
    });

    await check('Danh mục thiếu/trống/sai/trùng chặn quay và không tiêu thụ mã', () => {
      const { loadBanks } = require('../bankCatalog');
      const database = fixture();
      const engine = createLottery(database);
      const entry = input(database);
      const original = fs.readFileSync(process.env.BANK_CATALOG_PATH, 'utf8');
      try {
        for (const content of ['[]', '{}', 'invalid-json', '[{"code":"test@bank!","name":"Test"}]',
          '[{"code":"TEST","name":"Test"},{"code":"TEST","name":"Other"}]',
          '[{"code":"ONE","name":"Test"},{"code":"TWO","name":"Test"}]']) {
          fs.writeFileSync(process.env.BANK_CATALOG_PATH, content);
          rollback(database, () => engine.spin(entry), 'BANK_CATALOG_UNAVAILABLE');
          if (content !== '[]') assert.throws(loadBanks);
        }
        process.env.BANK_CATALOG_PATH += '.missing';
        rollback(database, () => engine.spin(entry), 'BANK_CATALOG_UNAVAILABLE');
      } finally {
        process.env.BANK_CATALOG_PATH = path.join(directory, 'test-banks.json');
        fs.writeFileSync(process.env.BANK_CATALOG_PATH, original);
      }
      assert.equal(engine.spin(entry).success, true);
      close(database);
    });

    await check('SĐT chuẩn hóa; đổi đại lý; cùng đại lý không gộp lượt', () => {
      const database = fixture();
      const engine = createLottery(database);
      assert.equal(normalizePhone('+84 900-000.001'), phoneFor(1));
      assert.equal(normalizePhone('84900000001'), phoneFor(1));
      for (const invalid of [null, 123, 'abc', '0000000000']) assert.throws(() => normalizePhone(invalid), { code: 'INVALID_PHONE' });
      engine.spin(input(database));
      const changed = engine.spin(input(database, '+84900000001', 'DL002'));
      assert.equal(changed.spinNumber, 2);
      assert.equal(latest(database).agency_code, 'DL002');
      assert.equal(engine.spin(input(database, phoneFor(2))).spinNumber, 1);
      const invalid = { ...input(database), agencyCode: 'NO' };
      rollback(database, () => engine.spin(invalid), 'INVALID_AGENCY');
      close(database);
    });
    await check('Lịch 1–90 với random tạch; người sau vẫn trúng vàng 100% theo a/b', () => {
      const database = fixture();
      const engine = createLottery(database, (minimum, maximum) => maximum - 1);
      assert.deepEqual(SCHEDULE, expected);
      for (let count = 1; count <= 90; count++) {
        const result = engine.spin(input(database));
        const position = ((count - 1) % 30) + 1;
        assert.equal(result.spinNumber, count);
        assert.equal(result.cycleNumber, Math.floor((count - 1) / 30) + 1);
        assert.equal(result.positionInCycle, position);
        assert.equal(latest(database).prize_code, position === 8 && count > 8 ? 'MAYMAN1' : expected[position]);
      }
      advance(database, engine, phoneFor(2), 14);
      assert.equal(latest(database, phoneFor(2)).prize_code, 'NHI');
      assert.equal(latest(database, phoneFor(2)).decision_reason, 'GUARANTEED_GOLD');
      advance(database, engine, phoneFor(2), 25);
      assert.equal(latest(database, phoneFor(2)).prize_code, 'MAYMAN1');
      assert.equal(latest(database, phoneFor(2)).decision_reason, 'GOLD_ALREADY_WON');
      assert.equal(database.prepare("SELECT COUNT(*) AS count FROM spin_logs WHERE prize_code IN ('NHI','NHAT')").get().count, 1);
      assert.equal(database.prepare("SELECT COUNT(*) AS count FROM spin_logs WHERE normalized_phone = ? AND prize_code = 'BA'").get(phoneFor(1)).count, 1);
      close(database);
    });
    for (const milestone of [14, 25]) {
      const multiplier = 2;
      // Each tuple specifies a, b and the expected number of winning outcomes.
      const cases = [[0, 0, 1], [1, 0, 2], [5, 0, 2],
        [1, 1, 0], [2, 1, 1], [3, 1, 2], [9, 1, 2],
        [2, 2, 0], [3, 2, 0], [4, 2, 1], [5, 2, 2], [10, 2, 2]];
      for (const [countA, countB, winningOutcomes] of cases) {
        for (let randomValue = 0; randomValue < multiplier; randomValue++) {
          await check(`Công thức mốc ${milestone}: a=${countA}, b=${countB}, random=${randomValue}`, () => {
            const database = fixture();
            for (let participant = 1; participant <= countA; participant++) {
              const phone = phoneFor(100 + participant);
              if (milestone === 25) seedMilestone(database, phone, 14, 'MAYMAN2');
              seedMilestone(database, phone, milestone, participant <= countB ? (milestone === 14 ? 'NHI' : 'NHAT') : (milestone === 14 ? 'MAYMAN2' : 'MAYMAN1'));
            }
            database.prepare('INSERT INTO phone_participants VALUES (?, ?)').run(phoneFor(1), milestone - 1);
            if (milestone === 25) seedMilestone(database, phoneFor(1), 14, 'MAYMAN2');
            const oldLogs = database.prepare('SELECT * FROM spin_logs ORDER BY id').all();
            let calls = 0;
            const engine = createLottery(database, (minimum, maximum) => {
              calls++;
              assert.equal(minimum, 0);
              assert.equal(maximum, multiplier);
              return randomValue;
            });
            engine.spin(input(database));
            const log = latest(database);
            const randomNeeded = winningOutcomes > 0 && winningOutcomes < multiplier;
            const won = randomValue < winningOutcomes;
            assert.equal(calls, randomNeeded ? 1 : 0);
            assert.equal(log.decision_a, countA);
            assert.equal(log.decision_b, countB);
            assert.equal(log.prize_code, won ? (milestone === 14 ? 'NHI' : 'NHAT') : (milestone === 14 ? 'MAYMAN2' : 'MAYMAN1'));
            assert.equal(log.decision_reason, winningOutcomes === 0 ? 'FORMULA_FALSE_CASH'
              : winningOutcomes === multiplier ? 'GUARANTEED_GOLD' : won ? 'RANDOM_GOLD' : 'RANDOM_CASH');
            assert.equal(log.rule_version, 'phone-v3');
            assert.deepEqual(database.prepare('SELECT * FROM spin_logs WHERE id < ? ORDER BY id').all(log.id), oldLogs);
            close(database);
          });
        }
      }
    }
    for (const milestone of [14, 25]) {
      await check(`Mốc ${milestone}: nối tiếp a=10/b=2 phát sáu vàng 100% rồi trở về 50%`, () => {
        const database = fixture();
        prepareMilestone(database, milestone, 10, 2);
        const oldLogs = database.prepare('SELECT * FROM spin_logs ORDER BY id').all();
        const oldStock = database.prepare('SELECT * FROM prizes ORDER BY id').all();
        const goldCode = milestone === 14 ? 'NHI' : 'NHAT';
        const cashCode = milestone === 14 ? 'MAYMAN2' : 'MAYMAN1';
        let calls = 0;
        let draw = 1;
        const engine = createLottery(database, (minimum, maximum) => {
          calls++;
          assert.equal(minimum, 0);
          assert.equal(maximum, 2);
          return draw;
        });
        for (let offset = 0; offset < 6; offset++) {
          const phone = phoneFor(1 + offset);
          if (offset > 0) {
            database.prepare('INSERT INTO phone_participants VALUES (?, ?)').run(phone, milestone - 1);
            if (milestone === 25) seedMilestone(database, phone, 14, 'MAYMAN2');
          }
          engine.spin(input(database, phone));
          const log = latest(database, phone);
          assert.equal(log.prize_code, goldCode);
          assert.equal(log.decision_reason, 'GUARANTEED_GOLD');
          assert.equal(log.decision_a, 10 + offset);
          assert.equal(log.decision_b, 2 + offset);
          assert.equal(log.rule_version, 'phone-v3');
          assert.equal(calls, 0);
        }
        assert.deepEqual(milestoneCounts(database, milestone), { eligible_count: 16, gold_count: 8 });
        const goldStock = database.prepare('SELECT * FROM prizes WHERE code = ?').get(goldCode);
        assert.equal(goldStock.remaining_quantity, oldStock.find(prize => prize.code === goldCode).remaining_quantity - 6);
        const phone = phoneFor(7);
        database.prepare('INSERT INTO phone_participants VALUES (?, ?)').run(phone, milestone - 1);
        if (milestone === 25) seedMilestone(database, phone, 14, 'MAYMAN2');
        const entry = input(database, phone);
        engine.spin(entry);
        const cashLog = latest(database, phone);
        assert.equal(cashLog.prize_code, cashCode);
        assert.equal(cashLog.decision_reason, 'RANDOM_CASH');
        assert.equal(cashLog.decision_a, 16);
        assert.equal(cashLog.decision_b, 8);
        assert.equal(calls, 1);
        engine.undo(cashLog.id);
        assert.deepEqual(milestoneCounts(database, milestone), { eligible_count: 16, gold_count: 8 });
        draw = 0;
        engine.spin(entry);
        const goldLog = latest(database, phone);
        assert.equal(goldLog.prize_code, goldCode);
        assert.equal(goldLog.decision_reason, 'RANDOM_GOLD');
        assert.equal(goldLog.decision_a, 16);
        assert.equal(goldLog.decision_b, 8);
        assert.equal(calls, 2);
        assert.deepEqual(milestoneCounts(database, milestone), { eligible_count: 17, gold_count: 9 });
        assert.deepEqual(database.prepare('SELECT * FROM spin_logs WHERE id <= ? ORDER BY id').all(oldLogs.at(-1).id), oldLogs);
        close(database);
      });
    }
    for (const [spin, code] of [[3, 'MAYMAN1'], [6, 'CAOLON'], [8, 'BA'], [14, 'NHI'], [25, 'NHAT']]) {
      await check(`Hết ${code}: chỉ trừ 50k, hủy hoàn 50k và replay theo kho hiện tại`, () => {
        const database = fixture();
        const isGold = code === 'NHI' || code === 'NHAT';
        if (isGold) prepareMilestone(database, spin);
        else database.prepare('INSERT INTO phone_participants VALUES (?, ?)').run(phoneFor(1), spin - 1);
        database.prepare('UPDATE prizes SET remaining_quantity = 0, total_quantity = used_quantity WHERE code = ?').run(code);
        const oldStock = database.prepare('SELECT * FROM prizes WHERE code = ?').get(code);
        const cash50 = database.prepare("SELECT * FROM prizes WHERE code = 'MAYMAN2'").get();
        let draws = 0;
        const engine = createLottery(database, () => { assert(isGold); draws++; return 0; });
        const entry = input(database);
        const result = engine.spin(entry);
        const log = latest(database);
        assert.equal(result.prize.id, cash50.id);
        assert.equal(result.prize.name, cash50.name);
        assert.equal(log.prize_code, 'MAYMAN2');
        assert.equal(log.decision_reason, isGold ? 'GOLD_OUT_OF_STOCK_CASH' : 'OUT_OF_STOCK_50K');
        assert.equal(draws, 0);
        if (isGold) assert.deepEqual(milestoneCounts(database, spin), { eligible_count: 1, gold_count: 0 });
        assert.deepEqual(database.prepare('SELECT * FROM prizes WHERE code = ?').get(code), oldStock);
        assert.equal(database.prepare("SELECT remaining_quantity FROM prizes WHERE code = 'MAYMAN2'").get().remaining_quantity, cash50.remaining_quantity - 1);
        engine.undo(log.id);
        assert.deepEqual(database.prepare("SELECT * FROM prizes WHERE code = 'MAYMAN2'").get(), cash50);
        database.prepare('UPDATE prizes SET remaining_quantity = 1, total_quantity = used_quantity + 1 WHERE code = ?').run(code);
        // An available prize does not require fallback stock.
        database.prepare("UPDATE prizes SET remaining_quantity = 0, total_quantity = used_quantity WHERE code = 'MAYMAN2'").run();
        engine.spin(entry);
        assert.equal(latest(database).prize_code, code);
        assert.equal(latest(database).decision_reason, isGold ? 'RANDOM_GOLD' : 'SCHEDULE');
        if (isGold) assert.deepEqual(milestoneCounts(database, spin), { eligible_count: 1, gold_count: 1 });
        close(database);
      });
      await check(`Hết ${code} và 50k: rollback toàn bộ`, () => {
        const database = fixture();
        if (code === 'NHI' || code === 'NHAT') prepareMilestone(database, spin);
        else database.prepare('INSERT INTO phone_participants VALUES (?, ?)').run(phoneFor(1), spin - 1);
        database.prepare("UPDATE prizes SET remaining_quantity = 0, total_quantity = used_quantity WHERE code IN (?, 'MAYMAN2')").run(code);
        const entry = input(database);
        rollback(database, () => createLottery(database).spin(entry), 'OUT_OF_STOCK');
        close(database);
      });
    }
    await check('Đồng thời fallback: chỉ một lượt nhận suất 50k cuối, lượt còn lại giữ mã', async () => {
      const source = fixture();
      source.prepare("UPDATE prizes SET remaining_quantity = 0, total_quantity = used_quantity WHERE code = 'CAOLON'").run();
      source.prepare("UPDATE prizes SET remaining_quantity = 1, total_quantity = used_quantity + 1 WHERE code = 'MAYMAN2'").run();
      const operations = [1, 2].map(number => {
        source.prepare('INSERT INTO phone_participants VALUES (?, 5)').run(phoneFor(number));
        return { input: input(source, phoneFor(number)) };
      });
      const file = path.join(directory, 'concurrent-fallback-50k.db');
      await source.backup(file);
      close(source);
      const results = await parallel(file, operations);
      assert.equal(results.filter(result => result.result?.success).length, 1);
      assert.equal(results.filter(result => result.error === 'OUT_OF_STOCK').length, 1);
      const database = new Database(file);
      openDatabases.add(database);
      assert.equal(database.prepare("SELECT remaining_quantity FROM prizes WHERE code = 'MAYMAN2'").get().remaining_quantity, 0);
      assert.equal(database.prepare("SELECT COUNT(*) AS count FROM spin_logs WHERE prize_code = 'MAYMAN2' AND decision_reason = 'OUT_OF_STOCK_50K'").get().count, 1);
      for (const [index, result] of results.entries()) {
        const failed = result.error === 'OUT_OF_STOCK';
        assert.equal(database.prepare('SELECT spin_count FROM phone_participants WHERE phone = ?').get(phoneFor(index + 1)).spin_count, failed ? 5 : 6);
        assert.equal(database.prepare('SELECT status FROM lucky_codes WHERE code = ?').get(operations[index].input.entryCode).status, failed ? 'unused' : 'used');
      }
      close(database);
    });
    const blockedAgencyCode = 'OTC.DL00020259';
    for (const milestone of [14, 25]) {
      const multiplier = 2;
      for (const [countA, countB] of [[0, 0], [multiplier - 1, 0], [multiplier, 1]]) {
        for (const agencyCode of [blockedAgencyCode, blockedAgencyCode.toLowerCase()]) {
          await check(`Đại lý chặn vàng: mốc ${milestone}, a=${countA}, b=${countB}, mã=${agencyCode}`, () => {
            const database = fixture();
            addAgency(database, agencyCode);
            prepareMilestone(database, milestone, countA, countB);
            const engine = createLottery(database, () => { throw new Error('Đại lý bị chặn không được random'); });
            const goldCode = milestone === 14 ? 'NHI' : 'NHAT';
            const cashCode = milestone === 14 ? 'MAYMAN2' : 'MAYMAN1';
            const oldGold = database.prepare('SELECT * FROM prizes WHERE code = ?').get(goldCode);
            const oldCash = database.prepare('SELECT * FROM prizes WHERE code = ?').get(cashCode);
            engine.spin(input(database, phoneFor(1), ` ${agencyCode} `));
            const log = latest(database);
            assert.equal(log.prize_code, cashCode);
            assert.equal(log.agency_code, agencyCode);
            assert.equal(log.decision_reason, 'AGENCY_GOLD_BLOCKED');
            assert.equal(log.decision_a, countA);
            assert.equal(log.decision_b, countB);
            assert.equal(log.rule_version, 'phone-v3');
            assert.deepEqual(milestoneCounts(database, milestone), { eligible_count: countA, gold_count: countB });
            assert.deepEqual(database.prepare('SELECT * FROM prizes WHERE code = ?').get(goldCode), oldGold);
            assert.equal(database.prepare('SELECT remaining_quantity FROM prizes WHERE code = ?').get(cashCode).remaining_quantity, oldCash.remaining_quantity - 1);
            close(database);
          });
        }
      }
      for (const agencyCode of [`${blockedAgencyCode}0`, `X${blockedAgencyCode}`]) {
        await check(`Mã gần giống không bị chặn: mốc ${milestone}, mã=${agencyCode}`, () => {
          const database = fixture();
          addAgency(database, agencyCode);
          prepareMilestone(database, milestone);
          createLottery(database, () => 0).spin(input(database, phoneFor(1), agencyCode));
          assert.equal(latest(database).prize_code, milestone === 14 ? 'NHI' : 'NHAT');
          assert.equal(latest(database).decision_reason, 'RANDOM_GOLD');
          assert.deepEqual(milestoneCounts(database, milestone), { eligible_count: 1, gold_count: 1 });
          close(database);
        });
      }
      await check(`Đại lý bị chặn mốc ${milestone}: hết tiền rollback; hủy và đổi đại lý khi quay lại`, () => {
        const database = fixture();
        addAgency(database, blockedAgencyCode);
        prepareMilestone(database, milestone, multiplier - 1);
        const engine = createLottery(database, () => { throw new Error('Không được random'); });
        const entry = input(database, phoneFor(1), blockedAgencyCode);
        const cashCode = milestone === 14 ? 'MAYMAN2' : 'MAYMAN1';
        const goldCode = milestone === 14 ? 'NHI' : 'NHAT';
        const oldGold = database.prepare('SELECT * FROM prizes WHERE code = ?').get(goldCode);
        database.prepare('UPDATE prizes SET remaining_quantity = 0, total_quantity = used_quantity WHERE code = ?').run(cashCode);
        const oldCash50 = database.prepare("SELECT * FROM prizes WHERE code = 'MAYMAN2'").get();
        database.prepare("UPDATE prizes SET remaining_quantity = 0, total_quantity = used_quantity WHERE code = 'MAYMAN2'").run();
        rollback(database, () => engine.spin(entry), 'OUT_OF_STOCK');
        database.prepare("UPDATE prizes SET remaining_quantity = ?, total_quantity = used_quantity + ? WHERE code = 'MAYMAN2'").run(oldCash50.remaining_quantity, oldCash50.remaining_quantity);
        database.prepare('UPDATE prizes SET remaining_quantity = 2, total_quantity = used_quantity + 2 WHERE code = ?').run(cashCode);
        engine.spin(entry);
        const blockedLog = latest(database);
        assert.equal(blockedLog.decision_reason, 'AGENCY_GOLD_BLOCKED');
        assert.deepEqual(database.prepare('SELECT * FROM prizes WHERE code = ?').get(goldCode), oldGold);
        engine.undo(blockedLog.id);
        engine.spin(entry);
        const blockedReplay = latest(database);
        assert.notEqual(blockedReplay.id, blockedLog.id);
        assert.equal(blockedReplay.decision_reason, 'AGENCY_GOLD_BLOCKED');
        engine.undo(blockedReplay.id);
        engine.spin({ ...entry, agencyCode: 'DL001' });
        assert.equal(latest(database).prize_code, goldCode);
        assert.equal(latest(database).decision_reason, 'GUARANTEED_GOLD');
        assert.deepEqual(milestoneCounts(database, milestone), { eligible_count: multiplier, gold_count: 1 });
        assert.equal(database.prepare('SELECT status FROM spin_logs WHERE id = ?').get(blockedLog.id).status, 'void');
        close(database);
      });
      await check(`Vàng cũ tại đại lý bị chặn vẫn giới hạn một vàng/SĐT ở mốc ${milestone}`, () => {
        const database = fixture();
        seedMilestone(database, phoneFor(1), 1, 'NHI', blockedAgencyCode, 'legacy');
        if (milestone === 25) seedMilestone(database, phoneFor(1), 14, 'MAYMAN2', blockedAgencyCode);
        database.prepare('UPDATE phone_participants SET spin_count = ? WHERE phone = ?').run(milestone - 1, phoneFor(1));
        createLottery(database, () => { throw new Error('SĐT đã có vàng không được random'); }).spin(input(database));
        assert.equal(latest(database).decision_reason, 'GOLD_ALREADY_WON');
        assert.equal(latest(database).prize_code, milestone === 14 ? 'MAYMAN2' : 'MAYMAN1');
        close(database);
      });
    }
    await check('Đại lý bị chặn giữ lịch 1–90, gồm 500k; hai mốc không đóng góp a/b', () => {
      const database = fixture();
      addAgency(database, blockedAgencyCode);
      const engine = createLottery(database, () => { throw new Error('Không được random'); });
      for (let spin = 1; spin <= 90; spin++) {
        engine.spin(input(database, phoneFor(1), blockedAgencyCode));
        const log = latest(database);
        const position = ((spin - 1) % 30) + 1;
        assert.equal(log.prize_code, position === 8 && spin > 8 ? 'MAYMAN1' : expected[position]);
        if (spin === 14 || spin === 25) assert.equal(log.decision_reason, 'AGENCY_GOLD_BLOCKED');
      }
      assert.deepEqual(milestoneCounts(database, 14), { eligible_count: 0, gold_count: 0 });
      assert.deepEqual(milestoneCounts(database, 25), { eligible_count: 0, gold_count: 0 });
      assert.equal(database.prepare("SELECT COUNT(*) AS count FROM spin_logs WHERE prize_code = 'BA'").get().count, 1);
      close(database);
    });
    for (const [agencyAt14, winsAt14, agencyAt25] of [
      [blockedAgencyCode, false, 'DL001'],
      ['DL001', false, blockedAgencyCode],
      ['DL001', true, blockedAgencyCode],
    ]) {
      await check(`Đổi đại lý: mốc 14 tại ${agencyAt14}, mốc 25 tại ${agencyAt25}, vàng14=${winsAt14}`, () => {
        const database = fixture();
        addAgency(database, blockedAgencyCode);
        const engine14 = createLottery(database, winsAt14 ? () => 0 : (minimum, maximum) => maximum - 1);
        advance(database, engine14, phoneFor(1), 14, agencyAt14);
        assert.equal(latest(database).prize_code, winsAt14 ? 'NHI' : 'MAYMAN2');
        advance(database, engine14, phoneFor(1), 24, agencyAt25);
        const engine25 = createLottery(database, () => {
          assert.notEqual(agencyAt25, blockedAgencyCode);
          return 0;
        });
        engine25.spin(input(database, phoneFor(1), agencyAt25));
        assert.equal(latest(database).prize_code, agencyAt25 === blockedAgencyCode ? 'MAYMAN1' : 'NHAT');
        assert.equal(latest(database).decision_reason, agencyAt25 === blockedAgencyCode ? 'AGENCY_GOLD_BLOCKED' : 'RANDOM_GOLD');
        assert.deepEqual(milestoneCounts(database, 25), agencyAt25 === blockedAgencyCode
          ? { eligible_count: 0, gold_count: 0 } : { eligible_count: 1, gold_count: 1 });
        close(database);
      });
    }
    await check('a/b lọc lịch sử theo đại lý đúng mốc; giữ legacy, mã thiếu/rỗng và lịch sử cũ', () => {
      const database = fixture();
      const records = [
        [201, blockedAgencyCode, 'MAYMAN2', 'DL001', 'NHAT'],
        [202, 'DL001', 'MAYMAN2', blockedAgencyCode, 'NHAT'],
        [203, null, 'MAYMAN2', null, 'MAYMAN1'],
        [204, ` ${blockedAgencyCode.toLowerCase()} `, 'NHI', 'DL001', 'MAYMAN1'],
        [205, 'DL001', 'NHI', blockedAgencyCode, 'MAYMAN1'],
        [206, '', 'MAYMAN2', '', 'MAYMAN1'],
        [207, `${blockedAgencyCode}0`, 'MAYMAN2', `${blockedAgencyCode}0`, 'MAYMAN1'],
        [208, blockedAgencyCode, 'MAYMAN2', blockedAgencyCode, 'MAYMAN1'],
        [209, 'DL001', 'MAYMAN2', ` ${blockedAgencyCode.toLowerCase()} `, 'MAYMAN1'],
      ];
      for (const [number, agency14, prize14, agency25, prize25] of records) {
        seedMilestone(database, phoneFor(number), 14, prize14, agency14, 'legacy');
        seedMilestone(database, phoneFor(number), 25, prize25, agency25);
      }
      const before = snapshot(database);
      assert.deepEqual(milestoneCounts(database, 14), { eligible_count: 6, gold_count: 1 });
      assert.deepEqual(milestoneCounts(database, 25), { eligible_count: 4, gold_count: 1 });
      assert.equal(snapshot(database), before);
      createLottery(database).undo(latest(database, phoneFor(207)).id);
      assert.deepEqual(milestoneCounts(database, 25), { eligible_count: 3, gold_count: 1 });
      assert.deepEqual(milestoneCounts(database, 14), { eligible_count: 6, gold_count: 1 });
      close(database);
    });
    await check('Danh sách chặn hỗ trợ thêm mã và danh sách rỗng; tham số SQL giữ mã có dấu nháy', () => {
      const original = [...GOLD_BLOCKED_AGENCY_CODES];
      const extraCode = "OTC.TEST'CODE";
      const database = fixture();
      try {
        GOLD_BLOCKED_AGENCY_CODES.add(extraCode);
        addAgency(database, extraCode);
        prepareMilestone(database, 14);
        createLottery(database, () => { throw new Error('Mã mới phải bị chặn'); }).spin(input(database, phoneFor(1), extraCode));
        assert.equal(latest(database).decision_reason, 'AGENCY_GOLD_BLOCKED');
        seedMilestone(database, phoneFor(2), 14, 'NHI', blockedAgencyCode);
        assert.deepEqual(milestoneCounts(database, 14), { eligible_count: 0, gold_count: 0 });
        GOLD_BLOCKED_AGENCY_CODES.clear();
        assert.deepEqual(milestoneCounts(database, 14), { eligible_count: 2, gold_count: 1 });
        assert.deepEqual(milestoneCounts(database, 25), { eligible_count: 0, gold_count: 0 });
      } finally {
        GOLD_BLOCKED_AGENCY_CODES.clear();
        original.forEach(code => GOLD_BLOCKED_AGENCY_CODES.add(code));
        close(database);
      }
    });
    await check('Điều kiện SĐT ưu tiên công thức, không random khi không đủ điều kiện', () => {
      for (const [milestone, earlierSpin, earlierPrize, reason] of [
        [14, 1, 'NHAT', 'GOLD_ALREADY_WON'],
        [25, 14, 'NHI', 'GOLD_ALREADY_WON'],
        [25, 1, 'NHAT', 'GOLD_ALREADY_WON'],
        [25, null, null, 'MILESTONE_14_INELIGIBLE'],
        [25, 14, 'MAYMAN1', 'MILESTONE_14_INELIGIBLE'],
      ]) {
        const database = fixture();
        if (earlierSpin) seedMilestone(database, phoneFor(1), earlierSpin, earlierPrize);
        database.prepare('INSERT INTO phone_participants VALUES (?, ?) ON CONFLICT(phone) DO UPDATE SET spin_count = excluded.spin_count')
          .run(phoneFor(1), milestone - 1);
        createLottery(database, () => { throw new Error('Không được random'); }).spin(input(database));
        const log = latest(database);
        assert.equal(log.prize_code, milestone === 14 ? 'MAYMAN2' : 'MAYMAN1');
        assert.equal(log.decision_reason, reason);
        assert.equal(log.decision_a, 0);
        assert.equal(log.decision_b, 0);
        close(database);
      }
    });
    for (const milestone of [14, 25]) {
      await check(`Mốc ${milestone}: hết vàng khi xác suất 100%; thiếu tiền rollback rồi quay lại`, () => {
        const database = fixture();
        const multiplier = 2;
        for (let participant = 1; participant < multiplier; participant++) {
          const phone = phoneFor(100 + participant);
          if (milestone === 25) seedMilestone(database, phone, 14, 'MAYMAN2');
          seedMilestone(database, phone, milestone, milestone === 14 ? 'MAYMAN2' : 'MAYMAN1');
        }
        database.prepare('INSERT INTO phone_participants VALUES (?, ?)').run(phoneFor(1), milestone - 1);
        if (milestone === 25) seedMilestone(database, phoneFor(1), 14, 'MAYMAN2');
        const engine = createLottery(database, () => { throw new Error('Không được random'); });
        const entry = input(database);
        const cashCode = 'MAYMAN2';
        const goldCode = milestone === 14 ? 'NHI' : 'NHAT';
        database.prepare('UPDATE prizes SET remaining_quantity = 0, total_quantity = used_quantity WHERE code IN (?, ?)')
          .run(goldCode, cashCode);
        rollback(database, () => engine.spin(entry), 'OUT_OF_STOCK');
        database.prepare('UPDATE prizes SET remaining_quantity = 1, total_quantity = used_quantity + 1 WHERE code = ?').run(cashCode);
        engine.spin(entry);
        const log = latest(database);
        assert.equal(log.prize_code, cashCode);
        assert.equal(log.decision_reason, 'GOLD_OUT_OF_STOCK_CASH');
        assert.equal(log.decision_a, multiplier - 1);
        assert.equal(log.decision_b, 0);
        assert.equal(database.prepare('SELECT status FROM lucky_codes WHERE code = ?').get(entry.entryCode).status, 'used');
        close(database);
      });
      await check(`Mốc ${milestone}: database sẵn sàng giữ phone-v3 và dữ liệu, hủy lượt cũ rồi quay theo công thức mới`, () => {
        const database = fixture();
        const multiplier = 2;
        for (let participant = 1; participant <= multiplier; participant++) {
          const phone = phoneFor(participant);
          if (milestone === 25) seedMilestone(database, phone, 14, 'MAYMAN2');
          seedMilestone(database, phone, milestone, participant === 1 ? (milestone === 14 ? 'NHI' : 'NHAT') : (milestone === 14 ? 'MAYMAN2' : 'MAYMAN1'));
        }
        const oldLog = latest(database);
        const before = snapshot(database);
        assert(database.prepare("SELECT 1 FROM schema_migrations WHERE version = 'phone-only-v3'").get());
        assert.equal(oldLog.rule_version, 'phone-v3');
        const engine = createLottery(database, () => { throw new Error('Xác suất 100% không được random'); });
        assert.equal(snapshot(database), before);
        engine.undo(oldLog.id);
        engine.spin({ ...input(database), entryCode: oldLog.entry_code });
        const replay = latest(database);
        assert.equal(replay.rule_version, 'phone-v3');
        assert.equal(replay.prize_code, oldLog.prize_code);
        assert.equal(replay.decision_reason, 'GUARANTEED_GOLD');
        assert.equal(replay.decision_a, multiplier - 1);
        assert.equal(replay.decision_b, 0);
        const voided = database.prepare('SELECT * FROM spin_logs WHERE id = ?').get(oldLog.id);
        assert.equal(voided.rule_version, 'phone-v3');
        assert.equal(voided.status, 'void');
        assert.notEqual(replay.id, oldLog.id);
        close(database);
      });
    }
    await check('Mốc 25 loại SĐT đã vàng/thiếu mốc 14; vàng hết chuyển tiền', () => {
      for (const previous of ['NHI', null, 'MAYMAN2']) {
        const database = fixture();
        seedMilestone(database, phoneFor(99), 14, 'MAYMAN2');
        seedMilestone(database, phoneFor(99), 25, 'NHAT');
        if (previous) seedMilestone(database, phoneFor(1), 14, previous);
        database.prepare('INSERT INTO phone_participants VALUES (?, 24) ON CONFLICT(phone) DO UPDATE SET spin_count = 24').run(phoneFor(1));
        database.prepare("UPDATE prizes SET remaining_quantity = 0, total_quantity = used_quantity WHERE code = 'NHAT'").run();
        createLottery(database, () => { throw new Error('Không được random'); }).spin(input(database));
        assert.equal(latest(database).prize_code, previous === 'MAYMAN2' ? 'MAYMAN2' : 'MAYMAN1');
        close(database);
      }
      const database = fixture();
      seedMilestone(database, phoneFor(99), 14, 'NHI');
      database.prepare('INSERT INTO phone_participants VALUES (?, 13)').run(phoneFor(1));
      database.prepare("UPDATE prizes SET remaining_quantity = 0, total_quantity = used_quantity WHERE code = 'NHI'").run();
      const engine = createLottery(database, () => { throw new Error('Không được random'); });
      const entry = input(database);
      database.prepare("UPDATE prizes SET remaining_quantity = 0, total_quantity = used_quantity WHERE code = 'MAYMAN2'").run();
      rollback(database, () => engine.spin(entry), 'OUT_OF_STOCK');
      database.prepare("UPDATE prizes SET remaining_quantity = 10, total_quantity = used_quantity + 10 WHERE code = 'MAYMAN2'").run();
      engine.spin(entry);
      assert.equal(latest(database).decision_reason, 'GOLD_OUT_OF_STOCK_CASH');
      close(database);
    });
    await check('Hủy từng SĐT, liên tiếp, giữ audit và quay lại mã cũ/mã mới', () => {
      const database = fixture();
      const engine = createLottery(database, (minimum, maximum) => maximum - 1);
      advance(database, engine, phoneFor(1), 15);
      const last = latest(database);
      const previous = database.prepare('SELECT * FROM spin_logs WHERE spin_number = 14').get();
      advance(database, engine, phoneFor(2), 20);
      const other = JSON.stringify(latest(database, phoneFor(2)));
      rollback(database, () => engine.undo(previous.id), 'NOT_LATEST_SPIN');
      engine.undo(last.id, 'admin');
      rollback(database, () => engine.undo(last.id), 'SPIN_ALREADY_VOID');
      engine.undo(previous.id);
      assert.deepEqual(milestoneCounts(database, 14), { eligible_count: 1, gold_count: 1 });
      assert.equal(JSON.stringify(latest(database, phoneFor(2))), other);
      const replay = engine.spin({ ...input(database), entryCode: previous.entry_code });
      assert.equal(replay.spinNumber, 14);
      assert.equal(latest(database).prize_code, 'MAYMAN2');
      assert.equal(latest(database).decision_reason, 'FORMULA_FALSE_CASH');
      assert.notEqual(latest(database).id, previous.id);
      assert.equal(database.prepare('SELECT status FROM spin_logs WHERE id = ?').get(previous.id).status, 'void');
      assert.equal(database.prepare('SELECT record_version FROM spin_logs WHERE id = ?').get(previous.id).record_version, 2);
      engine.undo(latest(database).id);
      assert.equal(engine.spin(input(database)).spinNumber, 14);
      assert.throws(() => database.prepare('DELETE FROM spin_logs WHERE id = ?').run(previous.id), /SPIN_LOCKED/);
      close(database);
    });
    for (const milestone of [14, 25]) {
      await check(`Hủy vàng mốc ${milestone} cập nhật a/b; replay random mới; giữ lịch sử`, () => {
        const database = fixture();
        const multiplier = 2;
        for (let participant = 1; participant <= multiplier; participant++) {
          const phone = phoneFor(100 + participant);
          if (milestone === 25) seedMilestone(database, phone, 14, 'MAYMAN2');
          seedMilestone(database, phone, milestone, participant === 1 ? (milestone === 14 ? 'NHI' : 'NHAT') : (milestone === 14 ? 'MAYMAN2' : 'MAYMAN1'));
        }
        database.prepare('INSERT INTO phone_participants VALUES (?, ?)').run(phoneFor(1), milestone - 1);
        if (milestone === 25) seedMilestone(database, phoneFor(1), 14, 'MAYMAN2');
        let draw = 0;
        const engine = createLottery(database, () => draw);
        engine.spin(input(database));
        const winner = latest(database);
        const other = JSON.stringify(latest(database, phoneFor(101)));
        assert.equal(winner.prize_code, milestone === 14 ? 'NHI' : 'NHAT');
        assert.equal(winner.rule_version, 'phone-v3');
        assert.deepEqual(milestoneCounts(database, milestone), { eligible_count: multiplier + 1, gold_count: 2 });
        engine.undo(winner.id);
        assert.deepEqual(milestoneCounts(database, milestone), { eligible_count: multiplier, gold_count: 1 });
        draw = 1;
        engine.spin({ ...input(database), entryCode: winner.entry_code });
        const replay = latest(database);
        assert.equal(replay.prize_code, milestone === 14 ? 'MAYMAN2' : 'MAYMAN1');
        assert.equal(replay.decision_reason, 'RANDOM_CASH');
        assert.equal(replay.decision_a, multiplier);
        assert.equal(replay.decision_b, 1);
        assert.notEqual(replay.id, winner.id);
        assert.equal(JSON.stringify(latest(database, phoneFor(101))), other);
        close(database);
      });
    }
    await check('Lỗi giữa transaction quay/hủy rollback cả kho mã và audit', () => {
      const database = fixture();
      const engine = createLottery(database);
      const entry = input(database);
      database.exec("CREATE TRIGGER fail_spin BEFORE UPDATE ON lucky_codes WHEN NEW.status = 'used' BEGIN SELECT RAISE(ABORT, 'INJECTED'); END");
      rollback(database, () => engine.spin(entry), 'INJECTED');
      database.exec('DROP TRIGGER fail_spin');
      engine.spin(entry);
      database.exec("CREATE TRIGGER fail_void BEFORE UPDATE OF status ON spin_logs BEGIN SELECT RAISE(ABORT, 'INJECTED'); END");
      rollback(database, () => engine.undo(latest(database).id), 'INJECTED');
      database.exec('DROP TRIGGER fail_void');
      engine.undo(latest(database).id);
      close(database);
    });
    await check('Thiếu cấu hình khác hết kho; hủy mốc 25 và 500k rồi replay', () => {
      const missing = fixture(false);
      missing.exec("DROP TRIGGER protect_rule_prize_delete; DELETE FROM prizes WHERE code = 'NHAT'");
      assert.throws(() => validatePrizeConfiguration(missing), { code: 'PRIZE_NOT_CONFIGURED' });
      close(missing);
      const database = fixture();
      const engine = createLottery(database);
      const award500 = advance(database, engine, phoneFor(1), 8);
      engine.undo(award500.id);
      engine.spin({ ...input(database), entryCode: award500.entry_code });
      assert.equal(database.prepare("SELECT COUNT(*) AS count FROM spin_logs WHERE prize_code = 'BA' AND status = 'active'").get().count, 1);
      seedMilestone(database, phoneFor(99), 14, 'MAYMAN2');
      seedMilestone(database, phoneFor(99), 25, 'NHAT');
      assert.equal(milestoneCounts(database, 25).gold_count, 1);
      engine.undo(latest(database, phoneFor(99)).id);
      assert.equal(milestoneCounts(database, 25).gold_count, 0);
      assert.equal(milestoneCounts(database, 25).eligible_count, 0);
      close(database);
    });

    function legacyFixture(file = ':memory:', awards = ['MAYMAN1', 'MAYMAN2', 'MAYMAN1', 'MAYMAN2', 'MAYMAN1', 'MAYMAN2']) {
      const database = new Database(file);
      openDatabases.add(database);
      database.exec(`CREATE TABLE agencies (id INTEGER PRIMARY KEY, code TEXT UNIQUE, name TEXT, province TEXT, address TEXT);
        CREATE TABLE prizes (id INTEGER PRIMARY KEY, code TEXT UNIQUE, prize_tier TEXT, name TEXT, image_url TEXT,
          total_quantity INTEGER, remaining_quantity INTEGER, used_quantity INTEGER);
        CREATE TABLE lucky_codes (id INTEGER PRIMARY KEY, code TEXT UNIQUE, serial_number TEXT, status TEXT, used_at TEXT, spin_log_id INTEGER);
        CREATE TABLE spin_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, spin_time TEXT, agency_code TEXT, agency_name TEXT, province TEXT,
          owner_name TEXT, phone TEXT, address TEXT, entry_code TEXT, serial_number TEXT, prize_id INTEGER,
          prize_tier TEXT, prize_name TEXT, prize_image TEXT, is_synced INTEGER DEFAULT 0, synced_at TEXT);
        CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);`);
      database.prepare("INSERT INTO agencies VALUES (1, 'DL001', 'Old agency', 'Old province', 'Old address')").run();
      for (const prize of db.prepare('SELECT * FROM prizes').all()) database.prepare('INSERT INTO prizes VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(prize.id, prize.code, prize.prize_tier, prize.name, prize.image_url, 10000, 10000, 0);
      for (const [index, code] of awards.entries()) {
        const prize = database.prepare('SELECT * FROM prizes WHERE code = ?').get(code);
        const phone = index % 2 ? '+84' + phoneFor(1).slice(1) : phoneFor(1);
        const log = database.prepare(`INSERT INTO spin_logs (spin_time, phone, entry_code, prize_id, prize_name, prize_tier, is_synced)
          VALUES (?, ?, ?, ?, ?, ?, 1)`).run('2026-09-10 12:00:00', phone, 'OLD' + index, prize.id, prize.name, prize.prize_tier);
        database.prepare("INSERT INTO lucky_codes (code, status, spin_log_id) VALUES (?, 'used', ?)").run('OLD' + index, log.lastInsertRowid);
        database.prepare('UPDATE prizes SET remaining_quantity = remaining_quantity - 1, used_quantity = used_quantity + 1 WHERE id = ?').run(prize.id);
      }
      return database;
    }
    await check('Migration 6 lượt cũ: backup, giữ kho/mã/ID, undo/replay, restart/idempotent', async () => {
      const legacyPath = path.join(directory, 'legacy.db');
      const legacy = legacyFixture(legacyPath);
      legacy.exec('UPDATE spin_logs SET prize_tier = NULL WHERE id < 6');
      const originalLogs = legacy.prepare('SELECT * FROM spin_logs ORDER BY id').all();
      const originalCodes = legacy.prepare('SELECT * FROM lucky_codes ORDER BY id').all();
      const originalStock = legacy.prepare('SELECT id, remaining_quantity, used_quantity, total_quantity FROM prizes ORDER BY id').all();
      close(legacy);
      const blockedStartup = spawnSync(process.execPath, ['-e', "require('./database')"], {
        cwd: path.join(__dirname, '..'), env: { ...process.env, DATABASE_PATH: legacyPath }, encoding: 'utf8',
      });
      assert.notEqual(blockedStartup.status, 0);
      assert(blockedStartup.stderr.includes('DATABASE_MIGRATION_REQUIRED'));
      const home = path.join(directory, 'home');
      fs.mkdirSync(home);
      for (let attempt = 0; attempt < 2; attempt++) {
        const result = spawnSync(process.execPath, [path.join(__dirname, 'migrate-database.js')], {
          env: { ...process.env, DATABASE_PATH: legacyPath, HOME: home }, encoding: 'utf8',
        });
        assert.equal(result.status, 0, result.stderr);
      }
      const backups = fs.readdirSync(path.join(home, '.quaythuongdha-backups')).sort();
      assert.equal(backups.length, 2);
      const backup = new Database(path.join(home, '.quaythuongdha-backups', backups[0]), { readonly: true });
      assert.deepEqual(backup.prepare('SELECT * FROM spin_logs ORDER BY id').all(), originalLogs);
      backup.close();
      const migrated = new Database(legacyPath);
      openDatabases.add(migrated);
      assert.deepEqual(migrated.prepare('SELECT * FROM lucky_codes ORDER BY id').all(), originalCodes);
      for (const stock of originalStock) {
        const updated = migrated.prepare('SELECT * FROM prizes WHERE id = ?').get(stock.id);
        const total = { MAYMAN1: 650, MAYMAN2: 900 }[updated.code] ?? stock.total_quantity;
        assert.equal(updated.total_quantity, total);
        assert.equal(updated.used_quantity, stock.used_quantity);
        assert.equal(updated.remaining_quantity, total - stock.used_quantity);
      }
      for (const [index, log] of migrated.prepare('SELECT * FROM spin_logs ORDER BY id').all().entries()) {
        for (const [field, value] of Object.entries(originalLogs[index])) {
          if (!['is_synced', 'synced_at', 'owner_name'].includes(field)) assert.equal(log[field], value);
        }
        assert.equal(log.spin_number, index + 1);
        assert.equal(log.rule_version, 'legacy');
        assert.equal(log.record_version, 3);
        assert.equal(log.bank_account_number, null);
        assert.equal(Object.hasOwn(log, 'owner_name'), false);
        assert.equal(log.is_synced, 0);
      }
      assert(!migrated.prepare('PRAGMA table_info(spin_logs)').all().some(column => column.name === 'campaign_id'));
      assert.equal(migrated.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE name = 'campaigns'").get().count, 0);
      assert.deepEqual(migrated.prepare('SELECT * FROM phone_participants').all(), [{ phone: phoneFor(1), spin_count: 6 }]);
      const before = snapshot(migrated);
      migrateLottery(migrated);
      assert.equal(snapshot(migrated), before);
      const engine = createLottery(migrated);
      rollback(migrated, () => engine.undo(1), 'NOT_LATEST_SPIN');
      engine.undo(6);
      rollback(migrated, () => engine.undo(6), 'SPIN_ALREADY_VOID');
      engine.undo(5);
      const replay = engine.spin({ ...input(migrated), entryCode: 'OLD4' });
      assert.equal(replay.spinNumber, 5);
      assert.equal(latest(migrated).prize_code, 'MAYMAN2');
      assert.equal(latest(migrated).rule_version, 'phone-v3');
      assert(latest(migrated).id > 6);
      close(migrated);
      const reopened = new Database(legacyPath);
      openDatabases.add(reopened);
      const replay6 = createLottery(reopened).spin(input(reopened));
      assert.equal(replay6.spinNumber, 6);
      assert.equal(latest(reopened).prize_code, 'CAOLON');
      close(reopened);
    });
    await check('Migration ngân hàng trên phone-v3 giữ active/void; chạy lại không reset kho', () => {
      const database = legacyFixture();
      require('../lotterySchema').migrateLottery(database);
      createLottery(database).undo(6);
      database.exec('UPDATE spin_logs SET is_synced = 1');
      const logs = database.prepare('SELECT * FROM spin_logs ORDER BY id').all();
      const participants = database.prepare('SELECT * FROM phone_participants').all();
      const codes = database.prepare('SELECT * FROM lucky_codes ORDER BY id').all();
      migrateLottery(database);
      for (const previous of logs) {
        const current = database.prepare('SELECT * FROM spin_logs WHERE id = ?').get(previous.id);
        for (const [field, value] of Object.entries(previous)) {
          if (!['owner_name', 'record_version', 'is_synced', 'synced_at'].includes(field)) assert.equal(current[field], value);
        }
        assert.equal(current.record_version, previous.record_version + 1);
        assert.equal(current.is_synced, 0);
        assert.equal(current.bank_name, null);
      }
      assert.deepEqual(database.prepare('SELECT * FROM phone_participants').all(), participants);
      assert.deepEqual(database.prepare('SELECT * FROM lucky_codes ORDER BY id').all(), codes);
      const engine = createLottery(database);
      engine.spin(input(database));
      const state = snapshot(database);
      migrateLottery(database);
      assert.equal(snapshot(database), state);
      engine.undo(latest(database).id);
      close(database);
    });

    await check('Tổng 650/900: từ chối đã phát quá tổng, rollback DDL; cho phép bằng tổng', () => {
      for (const [code, total] of Object.entries({ MAYMAN1: 650, MAYMAN2: 900 })) {
        const database = legacyFixture();
        require('../lotterySchema').migrateLottery(database);
        database.prepare('UPDATE prizes SET used_quantity = ?, remaining_quantity = total_quantity - ? WHERE code = ?')
          .run(total + 1, total + 1, code);
        const before = database.serialize();
        assert.throws(() => migrateLottery(database), /STOCK_RECONCILIATION_REQUIRED/);
        assert.deepEqual(database.serialize(), before);
        database.prepare('UPDATE prizes SET used_quantity = ?, remaining_quantity = total_quantity - ? WHERE code = ?')
          .run(total, total, code);
        migrateLottery(database);
        const prize = database.prepare('SELECT * FROM prizes WHERE code = ?').get(code);
        assert.equal(prize.total_quantity, total);
        assert.equal(prize.used_quantity, total);
        assert.equal(prize.remaining_quantity, 0);
        close(database);
      }
    });

    await check('Migration chặn dữ liệu không an toàn và rollback cả DDL', () => {
      const faults = [
        "UPDATE spin_logs SET phone = 'invalid' WHERE id = 1",
        "UPDATE spin_logs SET spin_time = '2026-02-30 12:00:00' WHERE id = 2",
        "UPDATE spin_logs SET prize_id = 999 WHERE id = 2",
        "UPDATE lucky_codes SET spin_log_id = NULL WHERE code = 'OLD1'",
        "CREATE TABLE campaigns (id INTEGER PRIMARY KEY); INSERT INTO campaigns VALUES (1)",
        "ALTER TABLE prizes ADD COLUMN reserved_quantity INTEGER DEFAULT 0; UPDATE prizes SET reserved_quantity = 1 WHERE code = 'NHI'",
      ];
      for (const fault of faults) {
        const database = legacyFixture();
        database.exec(fault);
        const before = database.serialize();
        assert.throws(() => migrateLottery(database), { code: 'LEGACY_RECONCILIATION_REQUIRED' });
        assert.deepEqual(database.serialize(), before);
        close(database);
      }
      const duplicate = legacyFixture(':memory:', ['NHI', 'NHAT']);
      assert.throws(() => migrateLottery(duplicate), { code: 'LEGACY_RECONCILIATION_REQUIRED' });
      close(duplicate);
    });
    await check('Giới hạn vàng/500k tính cả quà legacy ngoài mốc; a/b tính cả legacy', () => {
      const database = legacyFixture(':memory:', ['NHI', 'BA']);
      migrateLottery(database);
      const engine = createLottery(database, () => { throw new Error('Không random khi đã nhận vàng'); });
      advance(database, engine, phoneFor(1), 8);
      assert.equal(latest(database).prize_code, 'MAYMAN1');
      assert.equal(latest(database).decision_reason, 'CASH_500K_ALREADY_WON');
      advance(database, engine, phoneFor(1), 14);
      assert.equal(latest(database).prize_code, 'MAYMAN2');
      assert.equal(latest(database).decision_reason, 'GOLD_ALREADY_WON');
      advance(database, engine, phoneFor(1), 25);
      assert.equal(latest(database).prize_code, 'MAYMAN1');
      assert.equal(latest(database).decision_reason, 'GOLD_ALREADY_WON');
      close(database);
      const awards = Array(25).fill('MAYMAN2');
      awards[24] = 'NHAT';
      const history = legacyFixture(':memory:', awards);
      migrateLottery(history);
      assert.deepEqual(milestoneCounts(history, 25), { eligible_count: 1, gold_count: 1 });
      createLottery(history).undo(25);
      assert.deepEqual(milestoneCounts(history, 25), { eligible_count: 0, gold_count: 0 });
      close(history);
    });

    await check('Migration đánh số theo thời gian rồi ID, riêng từng SĐT', () => {
      const database = legacyFixture();
      database.prepare('UPDATE spin_logs SET phone = ? WHERE id IN (2, 4)').run(phoneFor(2));
      database.exec("UPDATE spin_logs SET spin_time = '2026-09-09 12:00:00' WHERE id = 6");
      migrateLottery(database);
      const firstPhone = database.prepare('SELECT id, spin_number FROM spin_logs WHERE normalized_phone = ? ORDER BY spin_number').all(phoneFor(1));
      assert.deepEqual(firstPhone, [{ id: 6, spin_number: 1 }, { id: 1, spin_number: 2 }, { id: 3, spin_number: 3 }, { id: 5, spin_number: 4 }]);
      assert.deepEqual(database.prepare('SELECT spin_count FROM phone_participants ORDER BY phone').all(), [{ spin_count: 4 }, { spin_count: 2 }]);
      assert.equal(undoEligibility(database, database.prepare('SELECT * FROM spin_logs WHERE id = 6').get()).canUndo, false);
      const other = database.prepare('SELECT * FROM spin_logs WHERE id = 4').get();
      assert.equal(undoEligibility(database, other).canUndo, true);
      createLottery(database).undo(other.id);
      assert.equal(database.prepare('SELECT spin_count FROM phone_participants WHERE phone = ?').get(phoneFor(1)).spin_count, 4);
      close(database);
    });

    await check('Migration bỏ cấu trúc kỳ rỗng và marker không reset', () => {
      const database = legacyFixture();
      database.pragma('foreign_keys = ON');
      database.exec(`CREATE TABLE campaigns (id INTEGER PRIMARY KEY, code TEXT, status TEXT, rule_version TEXT);
        CREATE TABLE phone_participants (campaign_id INTEGER REFERENCES campaigns(id), phone TEXT, spin_count INTEGER,
          PRIMARY KEY(campaign_id, phone));
        ALTER TABLE spin_logs ADD COLUMN campaign_id INTEGER;
        CREATE INDEX spin_phone_latest ON spin_logs(campaign_id, phone);
        CREATE TRIGGER protect_campaign_spin_delete BEFORE DELETE ON spin_logs
          WHEN OLD.campaign_id IS NOT NULL BEGIN SELECT RAISE(ABORT, 'SPIN_LOCKED'); END;`);
      migrateLottery(database);
      assert.equal(database.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE name = 'campaigns'").get().count, 0);
      assert.deepEqual(database.prepare('PRAGMA table_info(phone_participants)').all().filter(column => column.pk).map(column => column.name), ['phone']);
      assert.deepEqual(database.pragma('foreign_key_check'), []);
      close(database);
    });

    async function parallel(dbPath, operations) {
      const workers = operations.map(operation => new Worker(__filename, { workerData: { dbPath, ...operation } }));
      try {
        await Promise.all(workers.map(worker => new Promise((resolve, reject) => {
          worker.once('error', reject); worker.once('message', message => message.ready ? resolve() : reject(new Error('Not ready')));
        })));
        const results = workers.map(worker => new Promise((resolve, reject) => { worker.once('message', resolve); worker.once('error', reject); }));
        workers.forEach(worker => worker.postMessage('start'));
        return await Promise.all(results);
      } finally { await Promise.all(workers.map(worker => worker.terminate())); }
    }
    await check('Đồng thời: mã trùng, lượt cùng SĐT, hủy trùng và quay/hủy', async () => {
      const source = fixture();
      const file = path.join(directory, 'concurrent.db');
      await source.backup(file);
      close(source);
      const database = new Database(file);
      openDatabases.add(database);
      database.pragma('journal_mode = WAL');
      const entry = input(database);
      const duplicates = await parallel(file, [{ input: entry }, { input: entry }]);
      assert.equal(duplicates.filter(result => result.result).length, 1);
      assert.equal(duplicates.filter(result => result.error === 'ALREADY_USED').length, 1);
      const samePhone = await parallel(file, [{ input: input(database) }, { input: input(database) }]);
      assert.deepEqual(samePhone.map(result => result.result.spinNumber).sort(), [2, 3]);
      const last = latest(database);
      const undone = await parallel(file, [{ action: 'undo', id: last.id }, { action: 'undo', id: last.id }]);
      assert.equal(undone.filter(result => result.result).length, 1);
      assert.equal(undone.filter(result => result.error === 'SPIN_ALREADY_VOID').length, 1);
      const previous = latest(database);
      await parallel(file, [{ action: 'undo', id: previous.id }, { input: input(database) }]);
      const active = database.prepare("SELECT spin_number FROM spin_logs WHERE status = 'active' ORDER BY spin_number").all().map(row => row.spin_number);
      assert.deepEqual(active, Array.from({ length: active.length }, (_, index) => index + 1));
      assert.equal(database.prepare('SELECT spin_count FROM phone_participants').get().spin_count, active.length);
      assert.equal(database.prepare('SELECT COUNT(*) AS count FROM prizes WHERE remaining_quantity < 0 OR used_quantity < 0').get().count, 0);
      close(database);
    });
    for (const milestone of [14, 25]) {
      await check(`Đồng thời mốc ${milestone}: đọc a/b sau commit trước, chỉ phát một vàng`, async () => {
        const source = fixture();
        const multiplier = 2;
        const goldCode = milestone === 14 ? 'NHI' : 'NHAT';
        const cashCode = milestone === 14 ? 'MAYMAN2' : 'MAYMAN1';
        for (let participant = 1; participant <= multiplier; participant++) {
          const phone = phoneFor(100 + participant);
          if (milestone === 25) seedMilestone(source, phone, 14, 'MAYMAN2');
          seedMilestone(source, phone, milestone, participant === 1 ? goldCode : cashCode);
        }
        const operations = [1, 2].map(participant => {
          const phone = phoneFor(participant);
          source.prepare('INSERT INTO phone_participants VALUES (?, ?)').run(phone, milestone - 1);
          if (milestone === 25) seedMilestone(source, phone, 14, 'MAYMAN2');
          return { input: input(source, phone) };
        });
        const file = path.join(directory, `concurrent-gold-${milestone}.db`);
        await source.backup(file);
        close(source);
        const results = await parallel(file, operations);
        assert(results.every(result => result.result?.success));
        const database = new Database(file);
        openDatabases.add(database);
        const decisions = database.prepare('SELECT * FROM spin_logs WHERE normalized_phone IN (?, ?) AND spin_number = ? ORDER BY id')
          .all(phoneFor(1), phoneFor(2), milestone);
        assert.deepEqual(decisions.map(log => [log.decision_a, log.decision_b, log.prize_code, log.decision_reason]),
          [[multiplier, 1, goldCode, 'RANDOM_GOLD'], [multiplier + 1, 2, cashCode, 'FORMULA_FALSE_CASH']]);
        assert.deepEqual(milestoneCounts(database, milestone), { eligible_count: multiplier + 2, gold_count: 2 });
        close(database);
      });
    }

    for (const milestone of [14, 25]) {
      await check(`Đồng thời mốc ${milestone}: đại lý chặn không tác động a/b, chỉ phát một vàng còn lại`, async () => {
        const source = fixture();
        addAgency(source, blockedAgencyCode);
        const goldCode = milestone === 14 ? 'NHI' : 'NHAT';
        const cashCode = milestone === 14 ? 'MAYMAN2' : 'MAYMAN1';
        source.prepare('UPDATE prizes SET remaining_quantity = 1, total_quantity = used_quantity + 1 WHERE code = ?').run(goldCode);
        const operations = [1, 2, 3, 4].map(number => {
          const agencyCode = number <= 2 ? blockedAgencyCode : 'DL001';
          source.prepare('INSERT INTO phone_participants VALUES (?, ?)').run(phoneFor(number), milestone - 1);
          if (milestone === 25) seedMilestone(source, phoneFor(number), 14, 'MAYMAN2', agencyCode);
          return { input: input(source, phoneFor(number), agencyCode) };
        });
        const file = path.join(directory, `concurrent-blocked-gold-${milestone}.db`);
        await source.backup(file);
        close(source);
        const results = await parallel(file, operations);
        assert(results.every(result => result.result?.success));
        const database = new Database(file);
        openDatabases.add(database);
        for (const number of [1, 2]) {
          assert.equal(latest(database, phoneFor(number)).prize_code, cashCode);
          assert.equal(latest(database, phoneFor(number)).decision_reason, 'AGENCY_GOLD_BLOCKED');
        }
        const normalLogs = [3, 4].map(number => latest(database, phoneFor(number)));
        assert.deepEqual(normalLogs.map(log => log.prize_code).sort(), [goldCode, 'MAYMAN2'].sort());
        assert.deepEqual(normalLogs.map(log => log.decision_a).sort(), [0, 1]);
        assert.deepEqual(milestoneCounts(database, milestone), { eligible_count: 2, gold_count: 1 });
        assert.equal(database.prepare('SELECT remaining_quantity FROM prizes WHERE code = ?').get(goldCode).remaining_quantity, 0);
        close(database);
      });
    }

    function sheetHarness() {
      const rows = [];
      const sheet = {
        getLastRow: () => rows.length,
        getDataRange: () => ({ getValues: () => rows.map(row => [...row]) }),
        getRange: (rowNumber, column, height, width) => ({ setNumberFormat: () => {}, clearContent: () => {
          for (let offset = 0; offset < height; offset++) rows[rowNumber - 1 + offset][column - 1] = '';
        }, setValues: values => {
          assert.equal(values.length, height); assert.equal(values[0].length, width);
          rows[rowNumber - 1] ||= [];
          values[0].forEach((value, offset) => { rows[rowNumber - 1][column - 1 + offset] = value; });
        } }),
      };
      const context = createContext({
        LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock() {} }) },
        SpreadsheetApp: { getActiveSpreadsheet: () => ({ getActiveSheet: () => sheet }), flush() {} },
        ContentService: { MimeType: { JSON: 'json' }, createTextOutput: text => ({ setMimeType: () => JSON.parse(text) }) },
      });
      const source = fs.readFileSync(path.join(__dirname, '..', 'docs', 'google-sheets-sync.gs'), 'utf8');
      new Script(source).runInContext(context);
      return { rows, receive: payload => context.doPost({ postData: { contents: JSON.stringify(payload) } }) };
    }
    await check('Sheets: upsert, hủy/replay, trùng ID/phiên bản, đảo thứ tự và phản hồi lỗi', async () => {
      const database = fixture();
      const engine = createLottery(database);
      const harness = sheetHarness();
      const entry = input(database);
      engine.spin(entry);
      let captured;
      let mode = 'normal';
      const sync = createSheetSync(database, async (url, options) => {
        captured = JSON.parse(options.body);
        const result = harness.receive(captured);
        if (mode === 'undo-inflight') engine.undo(latest(database).id);
        if (mode === 'malformed') return { ok: true, json: async () => { throw new Error('Invalid JSON'); } };
        if (mode === 'error') return { ok: true, json: async () => ({ status: 'error' }) };
        if (mode === 'missing-ack') return { ok: true, json: async () => ({ status: 'success', protocol: 'spin-record-v3', acknowledgements: [] }) };
        return { ok: true, json: async () => result };
      });
      mode = 'undo-inflight';
      assert.equal((await sync()).count, 0);
      const oldPayload = captured;
      assert.equal(database.prepare('SELECT is_synced FROM spin_logs LIMIT 1').get().is_synced, 0);
      mode = 'normal';
      assert.equal((await sync()).count, 1);
      assert.equal(harness.rows[1][9], '[ĐÃ HỦY] MAYMAN2');
      assert.equal(harness.rows[1][7], entry.address);
      assert.equal(harness.rows[1][6], entry.phone);
      assert.equal(harness.rows[1][5], entry.bankAccountHolderName);
      assert.equal(harness.rows[1][4], entry.bankAccountNumber);
      assert.equal(harness.rows[1][3], entry.bankName);
      assert.equal(harness.rows[1][2], entry.agencyCode);
      assert.equal(harness.rows[1].length, 11);
      harness.receive(oldPayload);
      assert.equal(harness.rows[1][9], '[ĐÃ HỦY] MAYMAN2');
      harness.receive(captured);
      assert.equal(harness.rows.length, 2);
      engine.spin(entry);
      for (const failure of ['malformed', 'error', 'missing-ack']) {
        mode = failure;
        assert.equal((await sync()).success, false);
        assert.equal(latest(database).is_synced, 0);
      }
      mode = 'normal';
      assert.equal((await sync()).success, true);
      assert.equal(harness.rows.length, 3);
      assert.equal(harness.rows[2][9], 'MAYMAN2');
      assert.equal(harness.rows[2][7], entry.address);
      assert.equal(latest(database).address, entry.address);
      assert.notEqual(latest(database).address, '123 Nguyễn Trãi');
      assert.notEqual(harness.rows[1][0], harness.rows[2][0]);
      harness.rows.push([...harness.rows[2]]);
      assert.equal(harness.receive(captured).status, 'error');
      close(database);
    });

    await check('Sheets chuyển tiêu đề cũ, giữ vị trí cột, từ chối tiêu đề tùy biến', () => {
      const database = legacyFixture();
      migrateLottery(database);
      const record = database.prepare('SELECT * FROM spin_logs WHERE id = 1').get();
      const harness = sheetHarness();
      const payload = { action: 'sync_spins', protocol: 'spin-record-v3', data: [record] };
      assert.equal(harness.receive(payload).status, 'success');
      assert.equal(harness.rows[0].length, 11);
      assert.deepEqual(harness.rows[0], [
        'ID', 'Thời Gian', 'Mã Đại Lý', 'Tên Ngân Hàng', 'Số Tài Khoản Ngân Hàng', 'Tên Chủ Tài Khoản Ngân Hàng',
        'Số Điện Thoại', 'Địa Chỉ', 'Mã Dự Thưởng', 'Mã Quà Trúng', 'Vị Trí Trong Vòng'
      ]);
      assert.equal(harness.rows[1][0], record.id);
      assert.equal(harness.rows[1][2], record.agency_code || '');
      assert.equal(harness.rows[1][3], record.bank_name || '');
      assert.equal(harness.rows[1][4], record.bank_account_number || '');
      assert.equal(harness.rows[1][5], record.bank_account_holder_name || '');
      assert.equal(harness.rows[1][6], record.phone);
      assert.equal(harness.rows[1][7], record.address || '');
      assert.equal(harness.rows[1][8], record.entry_code);
      assert.equal(harness.rows[1][9], record.prize_code);
      assert.equal(harness.rows[1][10], record.position_in_cycle);
      assert.equal(harness.receive({ ...payload, protocol: 'spin-record-v2' }).status, 'error');
      harness.rows[0][6] = 'Custom';
      assert.equal(harness.receive(payload).status, 'error');
      close(database);
    });

    await check('API trong bộ nhớ: canUndo toàn lịch sử, bộ lọc, Excel, lịch sử và static', async () => {
      const app = require('../server');
      const token = db.prepare("SELECT value FROM settings WHERE key = 'admin_password'").get().value;
      function dispatch(url, method = 'GET', body, admin = false) {
        return new Promise((resolve, reject) => {
          const socket = new Duplex({ read() {}, write(chunk, encoding, callback) { callback(); } });
          const request = new IncomingMessage(socket);
          request.method = method; request.url = url;
          request.headers = { host: 'verification.invalid', ...(admin ? { authorization: `Bearer ${token}` } : {}) };
          if (body !== undefined) {
            const data = Buffer.from(JSON.stringify(body));
            request.headers['content-type'] = 'application/json'; request.headers['content-length'] = String(data.length); request.push(data);
          }
          request.push(null);
          const response = new ServerResponse(request);
          response.assignSocket(socket);
          const chunks = [];
          const write = response.write.bind(response); const end = response.end.bind(response);
          response.write = (chunk, ...args) => { if (chunk) chunks.push(Buffer.from(chunk)); return write(chunk, ...args); };
          response.end = (chunk, ...args) => { if (chunk) chunks.push(Buffer.from(chunk)); return end(chunk, ...args); };
          response.once('error', reject);
          response.once('finish', () => { resolve({ status: response.statusCode, body: Buffer.concat(chunks) }); socket.destroy(); });
          app.handle(request, response);
        });
      }
      async function request(...args) { const response = await dispatch(...args); return { status: response.status, data: JSON.parse(response.body.toString()) }; }
      assert.deepEqual((await request('/api/banks')).data.banks, [{ code: 'TEST', name: 'Ngân hàng kiểm thử' }]);
      const prizeRules = (await request('/api/admin/prizes', 'GET', undefined, true)).data.prizes;
      for (const [code, multiplier, cash] of [['NHI', 2, '50k'], ['NHAT', 2, '100k']]) {
        const rule = prizeRules.find(prize => prize.code === code).rule;
        assert(rule.includes(`a < b × ${multiplier} trả ${cash}`));
        assert(rule.includes(`(a − b × ${multiplier} + 1)/${multiplier} × 100%`));
        assert(rule.includes('giới hạn 0–100%'));
        assert(rule.includes(blockedAgencyCode) && rule.includes('không tính vào a/b'));
      }
      const entry = input(db);
      const firstCash = db.prepare("SELECT remaining_quantity FROM prizes WHERE code = 'MAYMAN2'").get().remaining_quantity;
      const firstHttp = await request('/api/spin', 'POST', entry);
      assert.equal(firstHttp.status, 200);
      const firstResponse = firstHttp.data;
      assert.equal(firstResponse.success, true);
      assert(firstResponse.prize.id && firstResponse.prize.name);
      assert.equal(db.prepare("SELECT remaining_quantity FROM prizes WHERE code = 'MAYMAN2'").get().remaining_quantity, firstCash - 1);
      assert.equal(db.prepare('SELECT status FROM lucky_codes WHERE code = ?').get(entry.entryCode).status, 'used');
      assert.equal(db.prepare('SELECT spin_count FROM phone_participants WHERE phone = ?').get(entry.phone).spin_count, 1);
      const afterFirst = snapshot(db);
      const duplicate = await request('/api/spin', 'POST', entry);
      assert.equal(duplicate.status, 400);
      assert.equal(duplicate.data.error, 'ALREADY_USED');
      assert.equal(snapshot(db), afterFirst);
      assert.equal(firstResponse.cycleNumber, 1);
      assert.equal(Object.hasOwn(firstResponse, 'campaignId'), false);
      const first = latest(db);
      assert.equal(first.rule_version, 'phone-v3');
      const secondEntry = input(db, phoneFor(1), 'DL002');
      await request('/api/spin', 'POST', secondEntry);
      const second = latest(db);
      const filtered = await request(`/api/admin/spins?q=${entry.entryCode}`, 'GET', undefined, true);
      assert.equal(filtered.data.spins[0].canUndo, false);
      assert.equal(filtered.data.spins[0].undoReason, 'NOT_LATEST_SPIN');
      assert.equal(filtered.data.spins[0].bank_account_number, entry.bankAccountNumber);
      assert.equal(filtered.data.spins[0].bank_account_holder_name, entry.bankAccountHolderName);
      assert.equal(Object.hasOwn(filtered.data.spins[0], 'owner_name'), false);
      assert.equal((await request(`/api/admin/spins?q=${encodeURIComponent(entry.bankAccountHolderName)}`, 'GET', undefined, true)).data.spins.length, 2);
      const newestOnly = await request(`/api/admin/spins?q=${secondEntry.entryCode}`, 'GET', undefined, true);
      assert.equal(newestOnly.data.spins[0].canUndo, true);
      assert.equal((await request(`/api/admin/spins/${first.id}`, 'DELETE', undefined, true)).status, 409);
      assert.equal((await request(`/api/admin/spins/${second.id}`, 'DELETE', undefined, true)).data.status, 'void');
      assert.equal((await request('/api/admin/spins?status=void', 'GET', undefined, true)).data.spins.length, 1);
      const history = await request('/api/history?phone=%2B84900000001');
      assert.equal(history.data.count, 1);
      assert.equal(history.data.history[0].position_in_cycle, 1);
      assert.equal(Object.hasOwn(history.data.history[0], 'campaign_id'), false);
      assert.equal(history.data.history[0].bank_name, entry.bankName);
      assert.equal(history.data.history[0].bank_account_number, entry.bankAccountNumber);
      assert.equal(history.data.history[0].bank_account_holder_name, entry.bankAccountHolderName);
      assert.equal((await request('/api/spin', 'POST', secondEntry)).data.spinNumber, 2);
      assert.equal((await request('/api/admin/stats', 'GET', undefined, true)).data.stats.participantCount, 1);
      const prize = db.prepare("SELECT * FROM prizes WHERE code = 'NHAT'").get();
      assert.equal((await request(`/api/admin/prizes/${prize.id}`, 'DELETE', undefined, true)).status, 409);
      const exported = await dispatch('/api/admin/export-spins', 'GET', undefined, true);
      const xlsx = require('xlsx');
      const workbook = xlsx.read(exported.body, { type: 'buffer' });
      const rows = xlsx.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]]);
      assert(rows.some(row => row['Trạng thái'] === 'Đã hủy' && row['Phiên bản bản ghi'] === 2));
      assert.equal(rows[0]['Vòng'], 1);
      assert(rows.some(row => row['Lượt tuyệt đối'] === 1));
      assert(rows.some(row => row['Lượt tuyệt đối'] === 2));
      assert.equal(Object.hasOwn(rows[0], 'Kỳ thưởng'), false);
      assert.equal(rows[0]['Tên ngân hàng'], entry.bankName);
      assert.equal(rows[0]['Số tài khoản ngân hàng'], '00123456789');
      assert.equal(rows[0]['Tên chủ tài khoản ngân hàng'], entry.bankAccountHolderName);
      assert.equal(Object.hasOwn(rows[0], 'Chủ đại lý'), false);
      assert.equal((await request('/api/admin/spins')).status, 401);
      for (const resource of ['/data.db', '/server.js', '/lottery.js', '/docs/google-sheets-sync.gs']) assert.equal((await dispatch(resource)).status, 404);
      for (const resource of ['/', '/main.js', '/style.css', '/admin/', '/admin/admin.js']) assert.equal((await dispatch(resource)).status, 200);
      for (const [number, agency14, agency25, prize25] of [
        [301, blockedAgencyCode, 'DL001', 'NHAT'],
        [302, 'DL001', blockedAgencyCode, 'NHAT'],
      ]) {
        seedMilestone(db, phoneFor(number), 14, 'MAYMAN2', agency14);
        seedMilestone(db, phoneFor(number), 25, prize25, agency25);
      }
      const stats = (await request('/api/admin/stats', 'GET', undefined, true)).data.stats;
      assert.deepEqual(stats.milestones, [
        { milestone: 14, eligible_count: 1, gold_count: 0 },
        { milestone: 25, eligible_count: 1, gold_count: 1 },
      ]);
      const old50 = db.prepare("SELECT remaining_quantity FROM prizes WHERE code = 'MAYMAN2'").get().remaining_quantity;
      db.prepare("UPDATE prizes SET remaining_quantity = 0, total_quantity = used_quantity WHERE code = 'MAYMAN2'").run();
      const failedEntry = input(db, phoneFor(999));
      const beforeFailed = snapshot(db);
      const failed = await request('/api/spin', 'POST', failedEntry);
      assert.equal(failed.status, 409);
      assert.equal(failed.data.success, false);
      assert.equal(failed.data.error, 'OUT_OF_STOCK');
      assert.equal(failed.data.message, 'Quà tặng hiện đã hết. Mã dự thưởng của bạn chưa được sử dụng và lượt quay chưa bị trừ. Vui lòng liên hệ đại lý hoặc ban tổ chức để được hỗ trợ và thử lại sau.');
      assert.equal(snapshot(db), beforeFailed);
      db.prepare("UPDATE prizes SET remaining_quantity = ?, total_quantity = used_quantity + ? WHERE code = 'MAYMAN2'").run(old50, old50);
      db.prepare('INSERT INTO phone_participants VALUES (?, 2)').run(phoneFor(999));
      db.prepare("UPDATE prizes SET remaining_quantity = 0, total_quantity = used_quantity WHERE code = 'MAYMAN1'").run();
      const fallback = await request('/api/spin', 'POST', failedEntry);
      assert.equal(fallback.status, 200);
      assert.equal(fallback.data.prize.id, db.prepare("SELECT id FROM prizes WHERE code = 'MAYMAN2'").get().id);
      assert.equal(latest(db, phoneFor(999)).decision_reason, 'OUT_OF_STOCK_50K');
      const fallbackExport = await dispatch('/api/admin/export-spins', 'GET', undefined, true);
      const fallbackWorkbook = xlsx.read(fallbackExport.body, { type: 'buffer' });
      const fallbackRows = xlsx.utils.sheet_to_json(fallbackWorkbook.Sheets[fallbackWorkbook.SheetNames[0]]);
      const exportedFallback = fallbackRows.find(row => Object.values(row).includes(failedEntry.entryCode));
      assert(exportedFallback);
      assert(Object.values(exportedFallback).includes('MAYMAN2'));
    });
    await check('UI hết kho: thông báo tiếng Việt, giữ dữ liệu nhập và bật lại nút quay', async () => {
      const message = 'Quà tặng hiện đã hết. Mã dự thưởng của bạn chưa được sử dụng và lượt quay chưa bị trừ. Vui lòng liên hệ đại lý hoặc ban tổ chức để được hỗ trợ và thử lại sau.';
      const fields = Object.fromEntries(Object.entries({ phone: '0900000001', adress: 'Địa chỉ kiểm thử', 'entry-code': 'TESTONLY', 'bank-name': 'Ngân hàng kiểm thử', 'bank-account-number': '00123456789', 'bank-account-holder-name': 'Nguyễn Thị Ánh' }).map(([key, value]) => [key, { value }]));
      const before = JSON.stringify(fields);
      const button = { textContent: 'QUAY THƯỞNG', disabled: false };
      let handler;
      const alerts = [];
      const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
      const start = source.indexOf('submitForm.addEventListener("submit",');
      const end = source.indexOf('// 3. Xử lý Tra Cứu', start);
      assert(start >= 0 && end > start);
      const context = createContext({
        document: { getElementById: id => fields[id] },
        submitForm: { addEventListener: (event, callback) => { assert.equal(event, 'submit'); handler = callback; }, querySelector: () => button },
        provinceHidden: { value: 'Hà Nội' }, agencyHidden: { value: 'DL001' },
        currentAgencies: [{ code: 'DL001', name: 'Đại lý kiểm thử' }],
        apiFetch: async () => ({ json: async () => ({ success: false, error: 'OUT_OF_STOCK', message }) }),
        showAlert: (...args) => alerts.push(args),
        console: { error: error => { throw error; } },
      });
      new Script(source.slice(start, end)).runInContext(context);
      await handler({ preventDefault() {} });
      assert.equal(alerts.length, 1);
      assert.equal(alerts[0][0], 'Tạm thời chưa thể quay thưởng');
      assert.equal(alerts[0][1], message);
      assert(!alerts[0].join(' ').includes('OUT_OF_STOCK'));
      assert.equal(JSON.stringify(fields), before);
      assert.equal(button.disabled, false);
      assert.equal(button.textContent, 'QUAY THƯỞNG');
    });
    await check('UI quay thành công: hiển thị đúng quà, popup và pháo hoa', async () => {
      const fields = Object.fromEntries(Object.entries({ phone: '0900000001', adress: 'Địa chỉ kiểm thử', 'entry-code': 'TESTONLY', 'bank-name': 'Ngân hàng kiểm thử', 'bank-account-number': '00123456789', 'bank-account-holder-name': 'Nguyễn Thị Ánh' }).map(([key, value]) => [key, { value }]));
      const button = { textContent: 'QUAY THƯỞNG', disabled: false };
      let handler;
      let popups = 0;
      let confetti = 0;
      const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
      const start = source.indexOf('submitForm.addEventListener("submit",');
      const end = source.indexOf('// 3. Xử lý Tra Cứu', start);
      assert(start >= 0 && end > start);
      const elements = Object.fromEntries(['rewardTierName', 'rewardResultName', 'rewardResultImg', 'rewardAgencyText', 'rewardCodeText', 'rewardSerialText', 'rewardSerialRow', 'rewardTimeText'].map(key => [key, { style: {} }]));
      const context = createContext({
        ...elements,
        document: { getElementById: id => fields[id] },
        submitForm: { addEventListener: (event, callback) => { handler = callback; }, querySelector: () => button },
        provinceHidden: { value: 'Hà Nội' }, agencyHidden: { value: 'DL001' },
        currentAgencies: [{ code: 'DL001', name: 'Đại lý kiểm thử' }],
        apiFetch: async (url, options) => {
          assert.equal(url, '/api/spin');
          assert.equal(JSON.parse(options.body).entryCode, 'TESTONLY');
          return { json: async () => ({ success: true, prize: { id: 6, tier: 'GIẢI MAY MẮN 2', name: '50k', image_url: '/img/test.png' }, agencyName: 'Đại lý kiểm thử', entryCode: 'TESTONLY', serialNumber: 'SR001', spinTime: '2026-12-01 10:00:00' }) };
        },
        assetUrl: value => value, formatSpinTime: value => value,
        openRewardModal: () => { popups++; }, fireConfetti: () => { confetti++; },
        showAlert: () => { throw new Error('Quay thành công không hiện lỗi'); },
        console: { error: error => { throw error; } },
      });
      new Script(source.slice(start, end)).runInContext(context);
      await handler({ preventDefault() {} });
      assert.equal(elements.rewardResultName.textContent, '50k');
      assert.equal(elements.rewardTierName.textContent, 'GIẢI MAY MẮN 2');
      assert.equal(elements.rewardCodeText.textContent, 'TESTONLY');
      assert.equal(popups, 1);
      assert.equal(confetti, 1);
      assert.equal(fields['entry-code'].value, '');
      assert.equal(fields.phone.value, '0900000001');
      assert.equal(button.disabled, false);
      assert.equal(button.textContent, 'QUAY THƯỞNG');
    });
    await check('Tài liệu và mẫu Apps Script khớp giao diện/code', () => {
      const source = fs.readFileSync(path.join(__dirname, '..', 'docs', 'google-sheets-sync.gs'), 'utf8').trim();
      const html = fs.readFileSync(path.join(__dirname, '..', 'admin', 'index.html'), 'utf8');
      assert.equal(html.match(/<pre id="apps-script-code">([\s\S]*?)<\/pre>/)[1].trim(), source);
      for (const filename of ['main.js', 'admin/admin.js', 'server.js', 'lottery.js', 'lotterySchema.js', 'syncWorker.js']) new Script(fs.readFileSync(path.join(__dirname, '..', filename), 'utf8'));
      const rules = fs.readFileSync(path.join(__dirname, '..', 'docs', 'luat-quay-thuong.md'), 'utf8');
      assert(rules.includes('a < b * 2') && rules.includes('phone-v3'));
      assert(rules.includes('GUARANTEED_GOLD') && rules.includes('(a - b * 2 + 1) / 2'));
      assert(!/a < b \* [34]|\(a - b \* [34] \+ 1\) \/ [34]/.test(rules));
      assert(rules.includes('AGENCY_GOLD_BLOCKED') && rules.includes(blockedAgencyCode));
      const documented = new Set();
      for (const line of rules.split('\n')) {
        const match = line.match(/^\| ([0-9, ]+) \| .* \| `([A-Z0-9]+)`/);
        if (!match) continue;
        for (const position of match[1].split(',').map(value => Number(value.trim()))) {
          assert(!documented.has(position)); documented.add(position);
          if (position !== 14 && position !== 25) assert.equal(expected[position], match[2]);
        }
      }
      assert.equal(documented.size, 30);
      const schema = fs.readFileSync(path.join(__dirname, '..', 'docs', 'schema.md'), 'utf8');
      const sections = [...schema.matchAll(/^### 2\.\d+\. (\w+)\n([\s\S]*?)(?=^### 2\.|^## 3\.)/gm)];
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(row => row.name);
      assert.deepEqual(sections.map(section => section[1]).sort(), tables);
      for (const [, table, content] of sections) {
        const fields = [...content.matchAll(/^\| `([^`]+)` \|/gm)].map(match => match[1]);
        assert.deepEqual(fields.sort(), db.prepare(`PRAGMA table_info(${table})`).all().map(column => column.name).sort());
      }
      assert(fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8').includes('(docs/luat-quay-thuong.md)'));
    });
    console.log(`\n${checks} kịch bản đạt; chỉ dùng database tạm.`);
  } finally {
    for (const database of openDatabases) if (database.open) database.close();
    if (oldWebhook === undefined) delete process.env.GOOGLE_SHEET_WEBHOOK_URL;
    else process.env.GOOGLE_SHEET_WEBHOOK_URL = oldWebhook;
    if (oldBankCatalog === undefined) delete process.env.BANK_CATALOG_PATH;
    else process.env.BANK_CATALOG_PATH = oldBankCatalog;
    fs.rmSync(directory, { recursive: true, force: true });
  }
}
