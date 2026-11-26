/**
 * Auto-creates a login (User row) for a newly registered employee and links it via employee.user_id,
 * so the mobile app can sign them in. Username = employee name, password = "<firstname lowercase>123"
 * (e.g. "Rudra Pandey" -> rudra / rudra123). The account is deliberately minimal: role USER, VIEW only,
 * no systems/pages/firms, so it can only do what the app's self-service endpoints allow.
 * Never throws: a failure here must not block employee registration.
 */
export async function ensureEmployeeLogin(db: any, emp: { id: bigint; name: string; user_id?: bigint | null }) {
  try {
    if (emp.user_id) return null;
    const name = (emp.name || '').trim().replace(/\s+/g, ' ');
    const first = name.split(' ')[0]?.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (!name || !first) return null;

    // Usernames are matched case-insensitively at login, so keep them unique that way.
    let userName = name;
    for (let n = 2; await db.user.findFirst({ where: { user_name: { equals: userName, mode: 'insensitive' } } }); n++) {
      userName = `${name} ${n}`;
    }

    const user = await db.user.create({
      data: {
        user_name: userName, name, password: `${first}123`, role: 'USER', modify_access: 'VIEW',
        system_access: [], page_access: {}, firm_access: [],
      },
    });
    await db.employee.update({ where: { id: emp.id }, data: { user_id: user.id } });
    return { userName, password: `${first}123` };
  } catch (err) {
    console.error('[ensureEmployeeLogin] skipped:', (err as Error).message);
    return null;
  }
}
