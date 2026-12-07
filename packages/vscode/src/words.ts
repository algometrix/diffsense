// Small wording helpers shared by the views. Pure.

/** "1 function", "3 functions". */
export const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** The last part of a repo-relative path: `tickets/service.py` is `service.py`. */
export const fileName = (file: string): string => file.slice(file.lastIndexOf("/") + 1);
