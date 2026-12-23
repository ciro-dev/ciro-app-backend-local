import { Model, Document, ProjectionType, QueryOptions } from 'mongoose';

/** The options `Model.updateOne` accepts. */
type UpdateOneOptions<T> = Parameters<Model<T>['updateOne']>[2];

export abstract class BaseRepository<T extends Document> {
  constructor(protected readonly model: Model<T>) {}

  async create(createEntityData: unknown): Promise<T> {
    const entity = new this.model(createEntityData);
    return await entity.save();
  }

  async findOne(
    filterQuery: Record<string, any>,
    projection?: ProjectionType<T>,
  ): Promise<T | null> {
    return this.model.findOne(filterQuery, projection).exec();
  }

  async findOneAndUpdate(
    filterQuery: Record<string, any>,
    updateQuery: Record<string, any>,
    options?: QueryOptions<T>,
  ): Promise<T | null> {
    return this.model
      .findOneAndUpdate(filterQuery, updateQuery, {
        returnDocument: 'after',
        ...options,
      })
      .exec() as unknown as Promise<T | null>;
  }

  async find(
    filterQuery: Record<string, any>,
    projection?: ProjectionType<T>,
    options?: QueryOptions<T>,
  ): Promise<T[]> {
    return this.model.find(filterQuery, projection, options).exec();
  }

  async updateOne(
    filterQuery: Record<string, any>,
    updateQuery: Record<string, any>,
    options?: UpdateOneOptions<T>,
  ) {
    return this.model.updateOne(filterQuery, updateQuery, options).exec();
  }
}
