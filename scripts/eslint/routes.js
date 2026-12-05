// Route files only delegate (issue #145). This is a rule of its own, and not an entry of no-restricted-syntax,
// because ESLint sets one severity for all the entries of a rule.

// A route handler written inside the route registration.
const INLINE_HANDLER =
  "CallExpression[callee.property.name=/^(get|post|put|patch|delete|on|all)$/][arguments.0.value=/^\\//]" +
  " > :matches(ArrowFunctionExpression, FunctionExpression)";

export default {
  rules: {
    "no-inline-handler": {
      create: (context) => ({
        [INLINE_HANDLER]: (node) =>
          context.report({ node, message: "Define the route handler outside the route registration." }),
      }),
    },
  },
};
