const {onCall, HttpsError} = require("firebase-functions/v2/https");

const TEAMS = ["teamBlack", "teamWhite"];
const ADMIN_EMAIL = "mk5minki@gmail.com";

function completePairs(draft, round, allowed) {
  if (draft?.session !== round.session || !Array.isArray(draft.rows) || draft.rows.length !== round.courts.length) {
    throw new HttpsError("failed-precondition", "코트 배정이 바뀌었어요. 대진을 다시 불러와주세요.");
  }
  const used = new Set();
  const pairs = new Map();
  draft.rows.forEach((row, index) => {
    if (row?.court !== round.courts[index] || !Array.isArray(row.players)
      || row.players.length !== 2 || row.players.some((name) => typeof name !== "string")) {
      throw new HttpsError("failed-precondition", "코트 배정을 다시 확인해주세요.");
    }
    if (row.players.every((name) => !name)) return;
    for (const name of row.players) {
      if (!allowed.has(name) || used.has(name)) {
        throw new HttpsError("failed-precondition", "사용할 코트마다 소속 팀 선수 2명을 중복 없이 지정해주세요.");
      }
      used.add(name);
    }
    pairs.set(row.court, row.players);
  });
  if (!pairs.size) throw new HttpsError("failed-precondition", "제출할 코트에 선수 2명을 지정해주세요.");
  return pairs;
}

function createMatch(round, court, black, white, membersByName) {
  const pairType = (pair) => {
    const genders = pair.map((name) => membersByName.get(name)?.gender || "m");
    if (genders.every((gender) => gender === "f")) return "여복";
    if (genders.every((gender) => gender === "m")) return "남복";
    return "혼복";
  };
  const blackType = pairType(black);
  const whiteType = pairType(white);
  return {
    id: `blind-${round.session}-${court}`, blindRoundSession: round.session,
    ourPair: black, oppPair: white, oppClub: "", ourScore: null, oppScore: null,
    round: round.round, court, courtType: blackType === whiteType ? blackType : "잡복",
    genderNotice: [blackType, whiteType].includes("남복") && [blackType, whiteType].includes("여복") ? "남여대결" : "",
    matchKind: "official", monthlyFormat: "teamBattle", monthlyTeamBattle: true,
  };
}

function eventStatus(matches) {
  const entered = (score) => score !== null && score !== undefined && score !== "" && Number.isFinite(Number(score));
  if (!matches.some((match) => entered(match.ourScore) || entered(match.oppScore))) return "upcoming";
  return matches.every((match) => entered(match.ourScore) && entered(match.oppScore)) ? "done" : "ongoing";
}

function submitBlindRoundHandler(db) {
  return async (request) => {
    if (!request.auth) throw new HttpsError("unauthenticated", "로그인 후 이용해주세요.");
    const {eventId, number, session, revision, action} = request.data || {};
    if (typeof eventId !== "string" || !/^[a-zA-Z0-9_-]{1,120}$/.test(eventId)
      || !Number.isSafeInteger(number) || number < 1 || typeof session !== "string" || session.length > 120
      || !["submit", "withdraw"].includes(action)
      || (action === "submit" && (typeof revision !== "string" || revision.length > 120))) {
      throw new HttpsError("invalid-argument", "제출할 라운드를 다시 선택해주세요.");
    }

    const {uid, token} = request.auth;
    const root = db.doc(`eventBlindRounds/${eventId}`);
    const eventRef = db.doc(`events/${eventId}`);
    return db.runTransaction(async (transaction) => {
      const [planSnapshot, eventSnapshot, roleSnapshot, membersSnapshot] = await transaction.getAll(
        root, eventRef, db.doc(`memberRoles/${uid}`), db.doc("club/members"),
      );
      const plan = planSnapshot.data();
      const event = eventSnapshot.data();
      const members = membersSnapshot.data()?.list || [];
      const member = members.find((item) => item.uid === uid);
      if (!member || (roleSnapshot.data()?.role !== "member" && token.email !== ADMIN_EMAIL)) {
        throw new HttpsError("permission-denied", "대회에 배정된 정회원 계정으로 이용해주세요.");
      }
      if (event?.type !== "monthly" || event.monthlyFormat !== "teamBattle"
        || typeof plan?.planId !== "string" || !/^[a-zA-Z0-9_-]{1,120}$/.test(plan.planId)
        || !plan.rounds?.some((round) => round.number === number)) {
        throw new HttpsError("failed-precondition", "대회 일정을 다시 확인해주세요.");
      }

      const roundRef = db.doc(`eventBlindRounds/${eventId}--${plan.planId}--${number}`);
      const accessRef = roundRef.collection("privateData").doc("teamAccess");
      const drafts = TEAMS.map((team) => roundRef.collection("privateData").doc(team));
      const [roundSnapshot, accessSnapshot, ...draftSnapshots] = await transaction.getAll(roundRef, accessRef, ...drafts);
      const round = roundSnapshot.data();
      const access = accessSnapshot.data();
      if (round?.session === session && round.status === "published") return {state: "published"};
      if (plan.status !== "open" || plan.round !== number || round?.status !== "open"
        || round.teamMode !== true || round.session !== session || round.round !== number || !Array.isArray(round.courts)) {
        throw new HttpsError("failed-precondition", "현재 진행할 라운드만 제출할 수 있어요. 라운드를 다시 확인해주세요.");
      }

      const membersByName = new Map(members.map((item) => [item.name, item]));
      const participants = new Set(event.participants || []);
      const allowed = ["black", "white"].map((side) => new Set(
        (event.monthlyTeams?.[side] || []).filter((name) => participants.has(name) && membersByName.has(name)),
      ));
      const team = TEAMS.findIndex((side, index) => access?.[side]?.includes(uid) && allowed[index].has(member.name));
      if (team === -1) throw new HttpsError("permission-denied", "이 라운드의 소속 팀에 배정된 회원만 제출할 수 있어요.");

      const ready = Object.fromEntries(TEAMS.map((side) => [side, round.ready?.[side] === true]));
      if (action === "withdraw") {
        if (ready[TEAMS[team]]) transaction.update(roundRef, {ready: {...ready, [TEAMS[team]]: false}});
        return {state: "draft"};
      }
      const teamDraft = draftSnapshots[team].data();
      if (teamDraft?.revision !== revision) throw new HttpsError("failed-precondition", "팀 배정이 바뀌었어요. 저장된 배정을 다시 확인해주세요.");
      const own = completePairs(teamDraft, round, allowed[team]);
      const otherTeam = 1 - team;
      if (!ready[TEAMS[otherTeam]]) {
        if (!ready[TEAMS[team]]) transaction.update(roundRef, {ready: {...ready, [TEAMS[team]]: true}});
        return {state: "waiting"};
      }

      const opponent = completePairs(draftSnapshots[otherTeam].data(), round, allowed[otherTeam]);
      if (own.size !== opponent.size || [...own.keys()].some((court) => !opponent.has(court))) {
        throw new HttpsError("failed-precondition", "양 팀이 같은 코트에 선수를 배정해야 공개할 수 있어요. 사용할 코트를 확인해주세요.");
      }
      if ([...own.values()].flat().some((name) => allowed[otherTeam].has(name))) {
        throw new HttpsError("failed-precondition", "흑백팀 소속이 겹쳐요. 관리자에게 팀 편성을 확인해주세요.");
      }
      const existing = event.matches || [];
      if (Math.max(0, ...existing.map((match) => Number(match.round) || 1)) + 1 !== number) {
        throw new HttpsError("failed-precondition", "경기 기록이 변경됐어요. 관리자가 현재 라운드를 확인해야 해요.");
      }

      const black = team === 0 ? own : opponent;
      const white = team === 0 ? opponent : own;
      const next = plan.rounds.find((entry) => entry.number > number);
      const matches = [...existing, ...round.courts.filter((court) => black.has(court))
        .map((court) => createMatch(round, court, black.get(court), white.get(court), membersByName))];
      transaction.update(eventRef, {matches, status: eventStatus(matches)});
      drafts.forEach((ref) => transaction.delete(ref));
      transaction.delete(accessRef);
      transaction.update(roundRef, {status: "published", ready: {teamBlack: true, teamWhite: true}});
      transaction.update(root, next ? {round: next.number, courts: next.courts} : {status: "published"});
      return {state: "published"};
    });
  };
}

exports.submitBlindRoundHandler = submitBlindRoundHandler;
exports.createSubmitBlindRound = (db) => onCall(submitBlindRoundHandler(db));
