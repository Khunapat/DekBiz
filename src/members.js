// Who is on the team. The bot lives in ONE LINE group: everyone in that group is
// on the team (all admins). The group is chosen once with a one-time code
// (GROUP_CODE, printed by setup.sh): "@<name> use this group <code>".
// People are remembered by LINE user id and display name only; no emails or phones.

export class Members {
  constructor({ db, line, now = () => new Date() }) {
    this.db = db;
    this.line = line;
    this.now = now;
    this.seen = new Map(); // uid -> day already written (one Sheet write per person per day)
  }

  teamGroup() { return this.db.kvGet('team_group', ''); }

  async all() { return (await this.db.all('Members')).filter((m) => m.line_user_id); }
  async byUid(uid) { return uid ? (await this.all()).find((m) => m.line_user_id === uid) || null : null; }

  /** Remember someone who spoke or tapped in the team group. Returns their name. */
  async touch(uid, groupId) {
    if (!uid) return '';
    const stamp = this.now().toISOString();
    const day = stamp.slice(0, 10);
    const known = await this.byUid(uid);
    if (known && this.seen.get(uid) === day) return known.name;
    const name = (await this.line.displayName(uid, groupId)) || known?.name || 'someone';
    if (known) await this.db.update('Members', 'line_user_id', uid, { name, last_seen: stamp });
    else await this.db.insert('Members', { line_user_id: uid, name, role: 'admin', first_seen: stamp, last_seen: stamp });
    this.seen.set(uid, day);
    return name;
  }

  /** Is this LINE user in the team group right now? (asks LINE; null = could not tell) */
  async inTeam(uid) {
    const group = await this.teamGroup();
    if (!group || !uid) return false;
    return this.line.isGroupMember(group, uid);
  }
}
