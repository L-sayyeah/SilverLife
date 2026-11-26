import Type from "typebox";
export const RouteSelectionSchema = Type.Object(
  {
    resultId: Type.String({ minLength: 1, maxLength: 128 }),
    originId: Type.String({ minLength: 1, maxLength: 128 }),
    destinationId: Type.String({ minLength: 1, maxLength: 128 }),
  },
  { additionalProperties: false },
);
