/** A factory that works one time. `current` gives the made value to a part that needs it later. */
export function once<Value>(name: string, make: () => Value): { create: () => Value; current: () => Value } {
  let made: { value: Value } | undefined;

  return {
    create() {
      if (made) throw new Error(`${name} was already created`);
      made = { value: make() };

      return made.value;
    },
    current() {
      if (!made) throw new Error(`${name} is not created yet`);

      return made.value;
    },
  };
}
