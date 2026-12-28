/** Employee columns that the HR list formatters read. Add a field here before reading it in one of them. */
export const empLite = {
  select: {
    name: true,
    emp_code: true,
    shift_start: true,
    shift_end: true,
    department: { select: { id: true, name: true } },
  },
} as const;

/** For lists that only show the employee's name. */
export const empName = { select: { name: true } } as const;
