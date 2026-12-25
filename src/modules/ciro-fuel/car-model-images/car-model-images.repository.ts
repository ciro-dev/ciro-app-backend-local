import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import {
  CarModelImage,
  CarModelImageLean,
} from './schemas/car-model-image.schema';

/** `brand` and `model` are always the normalized keys. */
@Injectable()
export class CarModelImagesRepository {
  constructor(
    @InjectModel(CarModelImage.name)
    private readonly carModelImagesModel: Model<CarModelImage>,
  ) {}

  findByBrandAndModel(
    brand: string,
    model: string,
  ): Promise<CarModelImageLean | null> {
    return this.carModelImagesModel
      .findOne({ brand, model })
      .lean<CarModelImageLean>()
      .exec();
  }

  /**
   * Inserts the model with `image` unless it exists, and returns the stored
   * document either way: when two requests race, both get the winner's image.
   * A concurrent upsert can still fail with a duplicate-key error (11000);
   * the service retries it as a plain read.
   */
  insertIfMissing(
    brand: string,
    model: string,
    image: string,
  ): Promise<CarModelImageLean> {
    return this.carModelImagesModel
      .findOneAndUpdate(
        { brand, model },
        { $setOnInsert: { brand, model, image } },
        { upsert: true, returnDocument: 'after', runValidators: true },
      )
      .lean<CarModelImageLean>()
      .orFail()
      .exec();
  }
}
