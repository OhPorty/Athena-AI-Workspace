let nextId = 1;

export function createStore() {
  const todos = [];
  return {
    add(text) {
      if (!text || !text.trim()) throw new Error("todo text is required");
      const todo = { id: nextId++, text: text.trim(), done: false };
      todos.push(todo);
      return todo;
    },
    complete(id) {
      const todo = todos.find((t) => t.id === id);
      if (!todo) throw new Error(`no todo ${id}`);
      todo.done = true;
      return todo;
    },
    list() {
      return [...todos];
    },
  };
}
