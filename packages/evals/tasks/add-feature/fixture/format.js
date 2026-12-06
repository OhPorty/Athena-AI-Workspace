export function format(todo) {
  return `${todo.done ? "[x]" : "[ ]"} ${todo.text}`;
}

export function formatAll(todos) {
  return todos.map(format).join("\n");
}
